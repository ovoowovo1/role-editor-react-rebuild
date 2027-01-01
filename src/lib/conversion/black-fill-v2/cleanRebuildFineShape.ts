import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { gapMap, propose } from './adaptiveFill';
import { planArcStrips } from './arcBands';
import { refineSolverShape } from './solverSetup';
import { composite, contained } from './compositor';
import { edgePlanner } from './edgeBands';
import { isColorLeak, isSolidBlack, visibleFlags } from './qualityValidator';
import { getBlackFillWasmSync } from './wasmKernel';
import type { Checkpoint, FillRequest, Material, Pose, Shape } from './types';

const noopTick: Checkpoint = () => undefined;

export function makeYieldTick(shouldAbort?: () => boolean): Checkpoint {
  let last = performance.now();
  const stopErr = new Error('CLEAN_REBUILD_ABORT');
  return () => {
    if (shouldAbort?.()) throw stopErr;
    const now = performance.now();
    if (now - last >= 24) {
      last = now;
      return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        if (shouldAbort?.()) throw stopErr;
      });
    }
    return undefined;
  };
}

/**
 * Build a lightweight ~180px optimization grid with backdrop and distance maps.
 * Reused across all WASM Shrink-Optimize-Heal and Clean Re-synthesis rounds.
 */
export async function buildFineOptShape(
  request: FillRequest,
  shape: Shape,
  resolution = 128
): Promise<Shape> {
  return refineSolverShape(request, shape, resolution, noopTick);
}

export interface CoarseEval {
  cells: Uint8Array;
  covered: number;
  total: number;
  leaks: number;
  spill: number;
  ratio: number;
}

export function evalOnGrid(stack: readonly Pose[], shape: Shape, threshold: number): CoarseEval {
  const g = shape.grid;
  const pixels = new Uint8Array(g.zone.length * 4);
  if (stack.length) composite(stack as Pose[], g, pixels);
  const cells = new Uint8Array(g.zone.length);
  const bg = shape.backdropRgba;
  let covered = 0;
  let leaks = 0;
  let spill = 0;
  for (let i = 0; i < cells.length; i++) {
    const k = i * 4;
    const a = pixels[k + 3];
    const z = g.zone[i];
    if (!z) {
      if (a >= 8) spill++;
      continue;
    }
    if (z === 2) {
      cells[i] = 3;
      continue;
    }
    const r = pixels[k];
    const gr = pixels[k + 1];
    const b = pixels[k + 2];
    const solid = isSolidBlack(r, gr, b, a, threshold);
    const leak = isColorLeak(r, gr, b, a, threshold);
    if (z === 3) {
      const fg = visibleFlags(r, gr, b, a, threshold, undefined, 0);
      if (leak) leaks++;
      cells[i] = leak || fg ? 4 : solid ? 2 : 0;
      continue;
    }
    const flags = visibleFlags(r, gr, b, a, threshold, bg, k);
    if (solid) covered++;
    if (leak) leaks++;
    cells[i] = solid ? 2 : leak || flags ? 4 : 1;
  }
  const total = Math.max(1, g.total);
  return { cells, covered, total, leaks, spill, ratio: covered / total };
}

export function filterValidPoses(stack: readonly Pose[], shape: Shape, minScale: number): Pose[] {
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const out: Pose[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) < floorScale) continue;
    if (!contained(p, shape)) continue;
    out.push(p);
  }
  return out;
}

/**
 * Freeze every layer outside `mutableIndices` and continuously optimize ONLY those
 * few surviving neighbors in exact top-down painter order using Rust WASM.
 * Zero collateral color leaks anywhere else in the layout.
 */
export async function optimizeSubsetLayers(
  stack: Pose[],
  mutableIndices: ReadonlySet<number>,
  fineShape: Shape,
  shape: Shape,
  threshold: number,
  minScale: number,
  penalty = 110,
  sweeps = 2
): Promise<Pose[]> {
  const wasm = getBlackFillWasmSync();
  if (!wasm || !mutableIndices.size || !stack.length) return stack;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  let minMut = stack.length;
  for (const idx of mutableIndices) {
    if (idx >= 0 && idx < minMut) minMut = idx;
  }
  if (minMut >= stack.length) return stack;

  wasm.ensureShapeGeom(fineShape);
  let cur = stack.slice();
  for (let pass = 0; pass < sweeps; pass++) {
    const gridId = wasm.optPrepareSweep(fineShape, cur);
    const next = cur.slice();
    for (let i = cur.length - 1; i >= minMut; i--) {
      if (!mutableIndices.has(i)) {
        wasm.optCommitLayer(gridId, cur[i]);
        continue;
      }
      wasm.optSetLayer(gridId, i, threshold, penalty, 0);
      const original = cur[i];
      let chosen = original;
      let bestScore = wasm.optEvalPose(gridId, original);
      for (const { pose: p } of [
        wasm.optSearchLayoutLayer(gridId, original),
        wasm.optSearchContourLayer(gridId, original)
      ]) {
        if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) < floorScale || !contained(p, shape)) continue;
        const score = wasm.optEvalPose(gridId, p);
        if (score > bestScore + 0.001) {
          bestScore = score;
          chosen = p;
        }
      }
      next[i] = chosen;
      wasm.optCommitLayer(gridId, chosen);
    }
    cur = next;
  }
  return cur;
}

/**
 * Heal small leaks and rim gaps on the lightweight fineShape grid within a strict layer budget.
 */
export function healOnFineGrid(
  input: readonly Pose[],
  fineShape: Shape,
  shape: Shape,
  pool: Material[],
  threshold: number,
  minScale: number,
  maxAdd: number,
  targetRatio: number,
  maxLeakRatio: number,
  seedOffset = 0
): Pose[] {
  let stack = input.slice();
  const plan = edgePlanner(shape, pool, fineShape.grid, false, threshold, minScale, 0);
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  let added = 0;
  for (let round = 0; round < 5 && added < maxAdd; round++) {
    const ev = evalOnGrid(stack, fineShape, threshold);
    const leakAllowed = Math.max(0, Math.ceil(ev.total * Math.max(maxLeakRatio, 0.0004)));
    if (ev.ratio >= targetRatio && ev.leaks <= leakAllowed && ev.spill === 0) break;
    const rem = maxAdd - added;
    let progress = false;
    if (rem > 0) {
      const arcCands = planArcStrips(
        shape,
        pool,
        fineShape.grid,
        ev.cells,
        false,
        threshold,
        floorScale,
        Math.min(3, rem),
        round + seedOffset,
        stack,
        0
      );
      if (arcCands.length) {
        const trial = [...arcCands.slice(0, Math.min(3, rem)), ...stack];
        const nextEv = evalOnGrid(trial, fineShape, threshold);
        if (nextEv.spill === 0 && nextEv.ratio > ev.ratio + 0.0003) {
          added += trial.length - stack.length;
          stack = trial;
          progress = true;
        }
      }
    }
    if (!progress && rem > 0) {
      const bandCands = plan(ev.cells, round + seedOffset, Math.min(4, rem), stack);
      if (bandCands.length) {
        const take = Math.min(bandCands.length, rem, Math.max(1, Math.min(4, Math.ceil(rem * 0.5))));
        const trial = [...bandCands.slice(0, take), ...stack];
        const nextEv = evalOnGrid(trial, fineShape, threshold);
        if (nextEv.spill === 0 && (nextEv.ratio > ev.ratio + 0.0003 || nextEv.leaks < ev.leaks)) {
          added += trial.length - stack.length;
          stack = trial;
          progress = true;
        }
      }
    }
    if (!progress && rem > 0) {
      const gm = gapMap(fineShape.grid, ev.cells, 2);
      const gap = gm(round + seedOffset);
      if (gap) {
        const cand = propose(
          stack,
          shape,
          pool,
          gap,
          round + seedOffset,
          stack.length + 1,
          false,
          threshold,
          floorScale
        );
        if (cand && cand.length > stack.length && cand.length <= input.length + maxAdd) {
          const nextEv = evalOnGrid(cand, fineShape, threshold);
          if (nextEv.spill === 0 && nextEv.ratio > ev.ratio + 0.0002) {
            added += cand.length - stack.length;
            stack = cand;
            progress = true;
          }
        }
      }
    }
    if (!progress) break;
  }
  return stack;
}
