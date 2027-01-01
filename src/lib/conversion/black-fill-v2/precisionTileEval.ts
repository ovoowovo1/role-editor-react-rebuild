import { composite, footprint } from './compositor';
import {
  BLACK_CHROMA_LIMIT,
  isColorLeak,
  isSolidBlack,
  isWhiteLeakPixel,
  isWhiteSolidPixel
} from './pixelClassification';
import type { GridTileBlock } from './precisionGridTiles';
import { isExposed, visibleFlags } from './qualityValidator';
import type { Grid, Pose } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

export interface PrecisionTileResult {
  stack: Pose[];
  cells: Uint8Array;
  solidProof?: Uint8Array;
  fullyProven?: boolean;
  covered: number;
  leaks: number;
  exposed: number;
  visible: number;
  loss: number;
  leakIndices: number[];
}

export interface TileEvalContext {
  white: boolean;
  threshold: number;
  cyan: number;
  transparentThreshold: boolean;
  strictPixelLock: boolean;
  trackLeakIndices: boolean;
  trackLossAndExposed: boolean;
  gridWidth: number;
  cacheSolidProof: boolean;
}

/**
 * With neither a foreground pose nor a sampled backdrop, the transparent
 * pixel classification is determined only by the zone. Avoid registering
 * and compositing a full empty tile in WASM (or allocating RGBA in JS).
 */
export function transparentTile(
  g: Grid,
  white: boolean,
  cells: Uint8Array,
  stack: Pose[]
): PrecisionTileResult {
  let exposed = 0;
  for (let i = 0; i < cells.length; i++) {
    const zone = g.zone[i];
    if (zone === 1) {
      cells[i] = 1;
      if (white) exposed++;
    } else if (zone === 2) {
      cells[i] = 3;
    }
  }
  return { stack, cells, covered: 0, leaks: 0, exposed, visible: 0, loss: 0, leakIndices: [] };
}

export function evaluatePrecisionTile(
  evalLocal: Pose[],
  block: GridTileBlock,
  bg: Float32Array | undefined,
  before: { stack: Pose[]; cells: Uint8Array; solidProof?: Uint8Array; fullyProven?: boolean } | undefined,
  ctx: TileEvalContext
): PrecisionTileResult | 'outside' | 'color' | 'noGain' {
  const g = block.grid;
  const cells = new Uint8Array(g.zone.length);
  const wasm = getBlackFillWasmSync();

  if (!evalLocal.length && !bg && ctx.transparentThreshold && !ctx.strictPixelLock) {
    return transparentTile(g, ctx.white, cells, evalLocal);
  }

  if (wasm) {
    const cacheTrial = ctx.cacheSolidProof && wasm.supportsSolidProof();
    const oldProof =
      cacheTrial &&
      before?.solidProof &&
      evalLocal.length > before.stack.length &&
      before.stack.every((p, i) => evalLocal[evalLocal.length - before.stack.length + i] === p)
        ? before.solidProof
        : undefined;
    if (oldProof && before?.fullyProven) {
      return { ...(before as PrecisionTileResult), stack: evalLocal };
    }
    const proof = cacheTrial ? new Uint8Array(g.zone.length) : undefined;
    const res = wasm.evalPrecisionTile(
      evalLocal,
      g,
      bg,
      ctx.white,
      ctx.threshold,
      ctx.cyan,
      ctx.strictPixelLock,
      before?.cells,
      cells,
      oldProof,
      proof
    );
    if (res.status === 1) return 'outside';
    if (res.status === 2) return 'color';
    if (res.status === 3) return 'noGain';
    const mappedLeaks = ctx.trackLeakIndices ? new Array<number>(res.leakIndices.length) : [];
    if (ctx.trackLeakIndices) {
      for (let li = 0; li < res.leakIndices.length; li++) {
        const idx = res.leakIndices[li];
        mappedLeaks[li] = (block.y + Math.floor(idx / g.width)) * ctx.gridWidth + block.x + (idx % g.width);
      }
    }
    return {
      stack: evalLocal,
      cells,
      solidProof: proof,
      fullyProven: proof?.every((v) => v !== 0),
      covered: res.covered,
      leaks: res.leaks,
      exposed: res.exposed,
      visible: res.visible,
      loss: res.loss,
      leakIndices: mappedLeaks
    };
  }

  const pixels = new Uint8Array(g.zone.length * 4);
  if (evalLocal.length) composite(evalLocal, g, pixels);
  const tile: PrecisionTileResult = {
    stack: evalLocal,
    cells,
    covered: 0,
    leaks: 0,
    exposed: 0,
    visible: 0,
    loss: 0,
    leakIndices: []
  };
  const { white, threshold, cyan, strictPixelLock, trackLeakIndices, trackLossAndExposed, gridWidth } = ctx;

  for (let i = 0; i < cells.length; i++) {
    const k = i * 4;
    const a = pixels[k + 3];
    if (!g.zone[i]) {
      if (a >= 8) return 'outside';
      continue;
    }
    if (g.zone[i] === 2) {
      cells[i] = 3;
      continue;
    }
    const r = pixels[k];
    const green = pixels[k + 1];
    const b = pixels[k + 2];
    if (cyan && (Math.min(green, b) - r) * a > cyan * 255) return 'color';
    const solid = white
      ? isWhiteSolidPixel(r, green, b, a, threshold)
      : isSolidBlack(r, green, b, a, threshold);
    const leak = white
      ? isWhiteLeakPixel(r, green, b, a, threshold)
      : isColorLeak(r, green, b, a, threshold);

    if (g.zone[i] === 3) {
      const fgFlags = white ? 0 : visibleFlags(r, green, b, a, threshold, undefined, 0);
      if (leak) {
        tile.leaks++;
        if (trackLeakIndices) {
          tile.leakIndices.push((block.y + Math.floor(i / g.width)) * gridWidth + block.x + (i % g.width));
        }
      }
      if (fgFlags) tile.visible++;
      cells[i] = leak || fgFlags ? 4 : solid ? 2 : 0;
      continue;
    }

    const flags = white ? 0 : visibleFlags(r, green, b, a, threshold, bg, k);
    if (solid) tile.covered++;
    if (leak) {
      tile.leaks++;
      if (trackLeakIndices) {
        tile.leakIndices.push((block.y + Math.floor(i / g.width)) * gridWidth + block.x + (i % g.width));
      }
    }
    if (trackLossAndExposed && bg) {
      const high = Math.max(bg[k], bg[k + 1], bg[k + 2]);
      const strength = Math.max(high - threshold, high - Math.min(bg[k], bg[k + 1], bg[k + 2])) / 255;
      tile.loss += (strength * (1 - a / 255)) ** 2;
    }
    if (flags) tile.visible++;
    if (trackLossAndExposed && (white ? a < 245 : isExposed(flags))) tile.exposed++;
    const cellVal = solid ? 2 : leak || flags ? 4 : 1;
    if (strictPixelLock && before && before.cells[i] === 2 && cellVal !== 2) return 'noGain';
    cells[i] = cellVal;
  }
  return tile;
}

export function rankRedundancyTs(
  useBlocks: readonly GridTileBlock[],
  useTiles: readonly { stack: readonly Pose[] }[],
  fullStack: readonly Pose[],
  white: boolean,
  threshold: number
): { soleSolid: Uint32Array; soleMask: Uint32Array } {
  const count = fullStack.length;
  const soleSolid = new Uint32Array(count);
  const soleMask = new Uint32Array(count);
  const whiteChroma = Math.max(8, threshold);
  const solidRemainLimit = 10 / 255;
  const refIndices = new Map<Pose, number[]>();
  for (let i = 0; i < count; i++) {
    const p = fullStack[i];
    let arr = refIndices.get(p);
    if (!arr) {
      arr = [];
      refIndices.set(p, arr);
    }
    arr.push(i);
  }
  for (let t = 0; t < useBlocks.length; t++) {
    const local = useTiles[t].stack;
    if (!local.length) continue;
    const g = useBlocks[t].grid;
    const n = g.zone.length;
    const globalIds = new Int32Array(local.length);
    const used = new Map<Pose, number>();
    for (let i = 0; i < local.length; i++) {
      const list = refIndices.get(local[i]);
      const k = used.get(local[i]) ?? 0;
      globalIds[i] = list ? list[Math.min(k, list.length - 1)] : 0;
      used.set(local[i], k + 1);
    }
    const solidCount = new Uint16Array(n);
    const soleSolidOwner = new Int32Array(n).fill(-1);
    const semiRemain = new Float32Array(n).fill(1);
    const semiCount = new Uint16Array(n);
    const soleSemiOwner = new Int32Array(n).fill(-1);
    const highestColor = new Int32Array(n).fill(-1);
    let anyColor = false;
    let anyMultiSemi = false;
    for (let li = 0; li < local.length; li++) {
      const gi = globalIds[li];
      footprint(local[li], g, (i, rgba) => {
        if (g.zone[i] !== 1) return;
        const r = rgba[0];
        const gr = rgba[1];
        const b = rgba[2];
        const a = rgba[3];
        const lo = Math.min(r, gr, b);
        const hi = Math.max(r, gr, b);
        const chroma = hi - lo;
        const isSolid = white
          ? a >= 245 && 255 - lo <= threshold && chroma <= whiteChroma
          : a >= 245 && hi <= threshold && chroma <= BLACK_CHROMA_LIMIT;
        if (isSolid) {
          const c = ++solidCount[i];
          if (c === 1) soleSolidOwner[i] = gi;
        } else {
          const isOff = white
            ? 255 - lo > threshold || chroma > whiteChroma
            : hi > threshold || chroma > BLACK_CHROMA_LIMIT;
          if (isOff) {
            highestColor[i] = li;
            anyColor = true;
          } else {
            const c = ++semiCount[i];
            if (c === 1) soleSemiOwner[i] = gi;
            semiRemain[i] *= Math.max(0, 1 - a / 255);
            if (c > 1 && solidCount[i] === 0) anyMultiSemi = true;
          }
        }
      });
    }
    const solidAboveColor = anyColor ? new Uint16Array(n) : null;
    const soleMaskOwner = anyColor ? new Int32Array(n).fill(-1) : null;
    if (anyColor || anyMultiSemi) {
      for (let li = 0; li < local.length; li++) {
        const gi = globalIds[li];
        footprint(local[li], g, (i, rgba) => {
          if (g.zone[i] !== 1) return;
          const r = rgba[0];
          const gr = rgba[1];
          const b = rgba[2];
          const a = rgba[3];
          const lo = Math.min(r, gr, b);
          const hi = Math.max(r, gr, b);
          const chroma = hi - lo;
          const isOff = white
            ? 255 - lo > threshold || chroma > whiteChroma
            : hi > threshold || chroma > BLACK_CHROMA_LIMIT;
          if (anyMultiSemi && solidCount[i] === 0 && semiCount[i] > 1 && !isOff) {
            const rem = semiRemain[i];
            if (rem <= solidRemainLimit + 1e-4) {
              const factor = Math.max(1e-6, 1 - a / 255);
              if (rem / factor > solidRemainLimit - 1e-4) soleSolid[gi]++;
            }
          }
          if (solidAboveColor && soleMaskOwner && highestColor[i] >= 0 && li > highestColor[i] && a >= 254 && !isOff) {
            const c = ++solidAboveColor[i];
            if (c === 1) soleMaskOwner[i] = gi;
          }
        });
      }
    }
    for (let i = 0; i < n; i++) {
      if (g.zone[i] !== 1) continue;
      if (solidCount[i] === 1 && soleSolidOwner[i] >= 0) soleSolid[soleSolidOwner[i]]++;
      else if (
        solidCount[i] === 0 &&
        semiCount[i] === 1 &&
        semiRemain[i] <= solidRemainLimit + 1e-4 &&
        soleSemiOwner[i] >= 0
      ) {
        soleSolid[soleSemiOwner[i]]++;
      }
      if (solidAboveColor && soleMaskOwner && highestColor[i] >= 0 && solidAboveColor[i] === 1 && soleMaskOwner[i] >= 0) {
        soleMask[soleMaskOwner[i]]++;
      }
    }
  }
  return { soleSolid, soleMask };
}
