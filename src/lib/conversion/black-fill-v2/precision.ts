import { getBlackFillWasmSync } from './wasmKernel';
import { composite, contained, footprint, layer, place, sample, toWorld } from './compositor';
import { MAX_LEAK, MAX_PATCH, BLACK_CHROMA_LIMIT, isColorLeak, isSolidBlack, visibleFlags, isExposed } from './qualityValidator';
import { makeGrid, nearestFocus } from './shapeAnalysis';
import { resolveMaxOutsideCyan, shouldUseTightThirdSeed, isNearCentralWhitePocket, hasNarrowWhitePocket } from './whiteFillGeometry';
import { createBackdropSampler } from './backdrop';
import { computeBoundarySpec, markUnreachableBoundary } from './reachability';
import { screenFan } from './whiteFan';
import type { BlackFillV2Result, FillRequest, Grid, Material, Pose, Shape } from './types';

export function precisionGrid(shape: Shape, scale: 1|2|4|8) {
  const step = Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320));
  return makeGrid(shape.polygon, shape.dumps ?? shape.dump, step / scale);
}

export type Rejection = 'limit'|'outside'|'color'|'noGain'|'empty';
interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
interface Tile {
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
// With neither a foreground pose nor a sampled backdrop, the transparent
// pixel classification is determined only by the zone. Avoid registering
// and compositing a full empty tile in WASM (or allocating RGBA in JS).
// Both the 8x verifier and 4x prescreen use exactly these cell values.
function transparentTile(g: Grid, white: boolean, cells: Uint8Array, stack: Pose[]): Tile {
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

export interface Checked {
  stack: Pose[];
  tiles: Tile[];
  result: BlackFillV2Result;
}
/** The normal compact policy allows silhouette-preserving reshuffles.
 * New weak-white deletion batches have a stricter contract: never lose
 * an old solid sample or introduce a new visible/colour sample. Unchanged
 * tiles share their cells, so they require no scan. */
export function preservesWhiteCells(before: Checked, after: Checked) {
  if (before.tiles.length !== after.tiles.length) return false;
  for (let i = 0; i < before.tiles.length; i++) {
    const a = before.tiles[i].cells, b = after.tiles[i].cells;
    if (a === b) continue;
    if (a.length !== b.length) return false;
    for (let k = 0; k < a.length; k++) {
      if ((a[k] === 2 && b[k] !== 2) || (a[k] !== 4 && b[k] === 4)) return false;
    }
  }
  return true;
}
export interface RedundancyReport {
  soleSolid: Uint32Array;
  soleMask: Uint32Array;
  gridScale?: 2 | 4 | 8;
}

const boundsCache = new WeakMap<Pose, Box>();

// Bound the full bilinear footprint, including transparent texels around the sprite.
function bounds(p: Pose): Box {
  const cached = boundsCache.get(p);
  if (cached) return cached;
  const m = p.m;
  const c = toWorld(p, { x: m.originX + m.width / 2, y: m.originY + m.height / 2 });
  const w = (m.width + 1) * Math.abs(p.sx) / 2;
  const h = (m.height + 1) * Math.abs(p.sy) / 2;
  const rx = Math.abs(p.cos) * w + Math.abs(p.sin) * h;
  const ry = Math.abs(p.sin) * w + Math.abs(p.cos) * h;
  const box: Box = { left: c.x - rx, right: c.x + rx, top: c.y - ry, bottom: c.y + ry };
  boundsCache.set(p, box);
  return box;
}

/** Conservative support overlap, including the bilinear sampling fringe. */
export function posesMayOverlap(a: Pose, b: Pose): boolean {
  const x = bounds(a), y = bounds(b);
  return x.left <= y.right && y.left <= x.right && x.top <= y.bottom && y.top <= x.bottom;
}

// Return bounding boxes of added/removed poses when all surviving poses preserve
// relative z-order. Handles duplicate Pose object references safely via index queues.
// Otherwise return null to fall back cleanly to the general full-tile scan.
function computeDirtyBoxes(priorStack: readonly Pose[], nextStack: readonly Pose[]): Box[] | null {
  const priorQueues = new Map<Pose, number[]>();
  const priorHead = new Map<Pose, number>();
  for (let i = 0; i < priorStack.length; i++) {
    const p = priorStack[i];
    let q = priorQueues.get(p);
    if (!q) {
      q = [];
      priorQueues.set(p, q);
      priorHead.set(p, 0);
    }
    q.push(i);
  }
  const dirty: Box[] = [];
  const matched = new Uint8Array(priorStack.length);
  let lastOrder = -1;
  for (let i = 0; i < nextStack.length; i++) {
    const p = nextStack[i];
    const q = priorQueues.get(p);
    if (!q) {
      dirty.push(bounds(p));
      continue;
    }
    const h = priorHead.get(p)!;
    if (h >= q.length) {
      dirty.push(bounds(p));
      continue;
    }
    const prevIdx = q[h];
    priorHead.set(p, h + 1);
    if (prevIdx < lastOrder) return null;
    lastOrder = prevIdx;
    matched[prevIdx] = 1;
  }
  for (let i = 0; i < priorStack.length; i++) {
    if (!matched[i]) dirty.push(bounds(priorStack[i]));
  }
  return dirty;
}

function tileIntersectsAny(g: Grid, step: number, dirtyBoxes: readonly Box[]): boolean {
  const left = g.x;
  const right = g.x + g.width * step;
  const top = g.y;
  const bottom = g.y + g.height * step;
  for (let i = 0; i < dirtyBoxes.length; i++) {
    const b = dirtyBoxes[i];
    if (b.left <= right && b.right >= left && b.top <= bottom && b.bottom >= top) {
      return true;
    }
  }
  return false;
}

/** A successfully verified partial black seed may be followed immediately
 * by a materially stronger coarse seed. A rejection or small gain falls
 * back to the normal alternating local refinement schedule. */
export function shouldPreferCoarseSeed(
  white: boolean,
  previousIncomingImproved: boolean,
  bestCoverage: number | undefined,
  pendingCoverage: number | undefined
): boolean {
  return !white && previousIncomingImproved && bestCoverage !== undefined && pendingCoverage !== undefined &&
    pendingCoverage > bestCoverage + 0.03;
}

export function improves(
  next: BlackFillV2Result,
  old: BlackFillV2Result | undefined,
  target: number,
  compact = false,
  maxLeakRatio = MAX_LEAK,
  minLayerGainCells = 0,
  compactFloorRatio?: number
) {
  if (next.spillSamples || !next.verification?.covered) return false;
  if (!old) return true;
  if (next.largestLeakArea > old.largestLeakArea && next.largestLeakArea >= MAX_PATCH) return false;
  const locked = compact || old.coveredRatio >= target;
  const minRatio = locked && compactFloorRatio !== undefined
    ? Math.min(old.coveredRatio, compactFloorRatio)
    : old.coveredRatio;
  if (next.coveredRatio < minRatio) return false;
  if (locked) {
    const allowLeakHeadroom = !next.white && maxLeakRatio > 0;
    if (allowLeakHeadroom) {
      const total = next.verification.total;
      const allowedLeaks = maxLeakRatio <= 0 ? 0 : Math.floor(total * maxLeakRatio);
      if (next.largestLeakArea > old.largestLeakArea && next.largestLeakArea >= MAX_PATCH) return false;
      if (next.leakSamples > Math.max(old.leakSamples, allowedLeaks)) return false;
      if ((next.visibleColorSamples ?? 0) > Math.max(old.visibleColorSamples ?? 0, allowedLeaks)) return false;
    } else if (
      next.largestLeakArea > old.largestLeakArea ||
      next.leakSamples > old.leakSamples ||
      (next.visibleColorSamples ?? 0) > (old.visibleColorSamples ?? 0)
    ) {
      return false;
    }
    return next.decorations.length < old.decorations.length;
  }
  const total = next.verification.total;
  const allowedLeaks = maxLeakRatio <= 0 ? 0 : Math.floor(total * maxLeakRatio);
  if (next.leakSamples > Math.max(old.leakSamples, allowedLeaks)) return false;
  if (!next.white && (next.visibleColorSamples ?? 0) > Math.max(old.visibleColorSamples ?? 0, allowedLeaks)) {
    return false;
  }
  if (minLayerGainCells > 0 && next.decorations.length > old.decorations.length && next.coveredRatio < target) {
    const addedLayers = next.decorations.length - old.decorations.length;
    const countTinyStub = (decos: readonly { scaleX: number; scaleY: number }[]) => {
      let c = 0;
      for (let i = 0; i < decos.length; i++) {
        const ax = Math.abs(decos[i].scaleX);
        const ay = Math.abs(decos[i].scaleY);
        const mn = Math.min(ax, ay);
        const mx = Math.max(ax, ay);
        if (mn < 0.08 && mx < mn * 1.8) c++;
      }
      return c;
    };
    const addedTiny = Math.max(0, countTinyStub(next.decorations) - countTinyStub(old.decorations));
    const gainedCells = next.verification.covered - (old.verification?.covered ?? 0);
    const leakImproved = next.leakSamples < old.leakSamples ||
      (!next.white && (next.visibleColorSamples ?? 0) < (old.visibleColorSamples ?? 0));
    const requiredGain = (addedLayers + addedTiny) * minLayerGainCells;
    if (!leakImproved && gainedCells < requiredGain) return false;
  }
  return (
    next.coveredRatio > old.coveredRatio ||
    next.decorations.length < old.decorations.length ||
    next.leakSamples < old.leakSamples
  );
}

export function createVerifier(
  request: FillRequest,
  shape: Shape,
  tileSize = 128,
  pool?: readonly Material[],
  yieldTask: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 0))
) {
  const grid = precisionGrid(shape, 8);
  const threshold = request.options.blackThreshold;
  const white = !!request.whiteCamp;
  // WASM receives an i32 threshold; do not shortcut invalid/overflowing inputs.
  const transparentThreshold = Number.isFinite(threshold) && threshold >= 0 && threshold <= 0x7fffffff;
  const cyan = resolveMaxOutsideCyan(threshold, request.whiteCamp === 'third' && request.options.concentrateCyan !== false);
  const maxLeakRatio = Math.max(0, request.options.maxLeakRatio ?? MAX_LEAK);
  const boundarySpec = pool?.length
    ? computeBoundarySpec(pool, white, threshold, request.options.minDecoScale, shape.extent)
    : null;
  const excludedBoundary = boundarySpec
    ? markUnreachableBoundary(grid, shape, boundarySpec)
    : 0;
  const { step, width, height, zone, total } = grid;
  // Bound the extra proof cache to dense Third White searches; each tile
  // needs one byte per pixel and is retained only with the exact incumbent.
  const cacheSolid = request.whiteCamp === 'third' && Number.isInteger(threshold) && threshold >= 0 && threshold <= 255 &&
    (request.options.maxLayerCount ?? request.options.preferredLayerCount) >= 900 && zone.length <= 12_000_000 &&
    shouldUseTightThirdSeed(shape, threshold, request.options.concentrateCyan !== false) &&
    isNearCentralWhitePocket(shape) && hasNarrowWhitePocket(shape, 1.5);
  const blocks: { x: number; y: number; grid: Grid }[] = [];
  const blockZone1: number[] = [];
  for (let y = 0; y < height; y += tileSize) for (let x = 0; x < width; x += tileSize) {
    const w = Math.min(width - x, tileSize);
    const h = Math.min(height - y, tileSize);
    const z = new Uint8Array(w * h);
    for (let r = 0; r < h; r++) z.set(zone.subarray((y + r) * width + x, (y + r) * width + x + w), r * w);
    let cap = 0;
    for (let i = 0; i < z.length; i++) if (z[i] === 1) cap++;
    blockZone1.push(cap);
    blocks.push({ x, y, grid: { width: w, height: h, x: grid.x + x * step, y: grid.y + y * step, step, zone: z, total: 0 } });
  }
  // The reachable denominator omits zone 3. Count its actual white samples
  // separately for white fills, without weakening any outside or leak check.
  const whiteBoundary: [number,number][] = [];
  if (white && excludedBoundary) {
    blocks.forEach(({grid:g},t)=>{
      for(let i=0;i<g.zone.length;i++)if(g.zone[i]===3)whiteBoundary.push([t,i]);
    });
  }
  const remainingZone1 = new Int32Array(blocks.length);
  for (let i = blocks.length - 2; i >= 0; i--) {
    remainingZone1[i] = remainingZone1[i + 1] + blockZone1[i + 1];
  }
  // A missing backdrop and a zero RGBA tile have the same evaluator inputs at a nonnegative threshold.
  const backdropForTile = createBackdropSampler(request, threshold >= 0);
  const tileBgs: (Float32Array | undefined | null)[] = new Array(blocks.length).fill(null);
  const safe = new WeakSet<Pose>();

  // Source-over cannot erase alpha. Check each new white transform once,
  // before either raster backend can discard weak antialiasing samples.
  const outsideRows = new Map<number, number[]>();
  function spillsWhite(p: Pose) {
    const box = bounds(p);
    const left = Math.max(0, Math.floor((box.left-grid.x)/step));
    const right = Math.min(width, Math.ceil((box.right-grid.x)/step));
    const top = Math.max(0, Math.floor((box.top-grid.y)/step));
    const bottom = Math.min(height, Math.ceil((box.bottom-grid.y)/step));
    const rgba = new Float64Array(4);
    for (let y=top; y<bottom; y++) {
      let spans = outsideRows.get(y);
      if (!spans) {
        spans = [];
        for (let x=0; x<width;) {
          if (zone[y*width+x]) { x++; continue; }
          spans.push(x);
          while (x<width && !zone[y*width+x]) x++;
          spans.push(x);
        }
        outsideRows.set(y,spans);
      }
      const dy = grid.y+(y+.5)*step-p.y;
      for (let i=0; i<spans.length; i+=2) {
        const end = Math.min(right,spans[i+1]);
        for (let x=Math.max(left,spans[i]); x<end; x++) {
          const dx = grid.x+(x+.5)*step-p.x;
          sample(p.m,(dx*p.cos+dy*p.sin)/p.sx-p.m.originX-.5,
            (dy*p.cos-dx*p.sin)/p.sy-p.m.originY-.5,rgba);
          if (rgba[3]>0) return true;
        }
      }
    }
    return false;
  }

  async function check(
    stack: Pose[],
    prior?: Checked,
    compact = false,
    compactFloorCells?: number,
    strictWhiteArtifacts = false
  ): Promise<Checked | Rejection> {
    if (!stack.length || !total) return 'empty';
    if (stack.length > (request.options.maxLayerCount ?? Infinity)) return 'limit';
    for (const p of stack) if (!safe.has(p)) {
      if (!contained(p, shape)) return 'outside';
      if (white && spillsWhite(p)) return 'outside';
      safe.add(p);
    }
    const lockCoverage = !!(prior && (compact || (!white && prior.result.coveredRatio >= request.options.targetCoverage)));
    const effectiveFloorCells = lockCoverage
      ? (compactFloorCells ?? (prior!.result.verification?.covered ?? 0))
      : undefined;
    const strictPixelLock = false;
    if (lockCoverage && stack.length >= prior!.stack.length) return 'noGain';

    const dirtyBoxes = prior ? computeDirtyBoxes(prior.stack, stack) : null;
    const boxes = dirtyBoxes === null ? stack.map(bounds) : null;
    const tiles: Tile[] = [];
    let covered = 0, leaks = 0, exposed = 0, visible = 0, loss = 0;
    let last = performance.now();
    const allowLeakHeadroom = !white && lockCoverage && maxLeakRatio > 0;
    const allowedLeaks = maxLeakRatio <= 0 ? 0 : Math.floor(total * maxLeakRatio);
    const preserveWhiteArtifacts = white && strictWhiteArtifacts && !!prior;
    const leakBudget = !preserveWhiteArtifacts && (!lockCoverage || allowLeakHeadroom) && prior
      ? Math.max(prior.result.leakSamples, allowedLeaks)
      : prior?.result.leakSamples;
    const visibleBudget = !white && (!lockCoverage || allowLeakHeadroom) && prior
      ? Math.max(prior.result.visibleColorSamples ?? 0, allowedLeaks)
      : (prior?.result.visibleColorSamples ?? 0);

    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index];
      const g = block.grid;
      const before = prior?.tiles[index];
      let tile: Tile | undefined = before;
      let needsEval = false;
      let local: Pose[] | undefined;

      if (dirtyBoxes !== null && before) {
        if (tileIntersectsAny(g, step, dirtyBoxes)) {
          const gRight = g.x + g.width * step;
          const gBottom = g.y + g.height * step;
          local = [];
          for (let i = 0; i < stack.length; i++) {
            const p = stack[i];
            const b = bounds(p);
            if (b.left <= gRight && b.right >= g.x && b.top <= gBottom && b.bottom >= g.y) {
              local.push(p);
            }
          }
          if (local.length !== before.stack.length || !local.every((p, i) => p === before.stack[i])) {
            needsEval = true;
          }
        }
      } else {
        const gRight = g.x + g.width * step;
        const gBottom = g.y + g.height * step;
        local = [];
        const bList = boxes!;
        for (let i = 0; i < stack.length; i++) {
          const b = bList[i];
          if (b.left <= gRight && b.right >= g.x && b.top <= gBottom && b.bottom >= g.y) {
            local.push(stack[i]);
          }
        }
        if (!before || local.length !== before.stack.length || !local.every((p, i) => p === before.stack[i])) {
          needsEval = true;
        }
      }

      if (needsEval) {
        const evalLocal = local!;
        let bg = tileBgs[index];
        if (bg === null) {
          bg = white ? undefined : await backdropForTile(g, () => undefined);
          tileBgs[index] = bg;
        }
        const cells = new Uint8Array(g.zone.length);
        const wasm = getBlackFillWasmSync();
        if (!evalLocal.length && !bg && transparentThreshold && !strictPixelLock) {
          tile = transparentTile(g, white, cells, evalLocal);
        } else if (wasm) {
          const cacheTrial = cacheSolid && wasm.supportsSolidProof() && stack.length >= 550;
          const oldProof = cacheTrial && before?.solidProof && evalLocal.length > before.stack.length &&
            before.stack.every((p,i)=>evalLocal[evalLocal.length-before.stack.length+i]===p)
            ? before.solidProof : undefined;
          if (oldProof && before?.fullyProven) {
            // Every sample in this tile is already invariant to the newly
            // prepended layers, including spill at the target boundary.
            tile = { ...before, stack: evalLocal };
          } else {
            const proof = cacheTrial ? new Uint8Array(g.zone.length) : undefined;
            const res = wasm.evalPrecisionTile(
              evalLocal,
              g,
              bg,
              white,
              threshold,
              cyan,
              strictPixelLock,
              before?.cells,
              cells,
              oldProof,
              proof
            );
            if (res.status === 1) return 'outside';
            if (res.status === 2) return 'color';
            if (res.status === 3) return 'noGain';
            const mappedLeaks = new Array<number>(res.leakIndices.length);
            for (let li = 0; li < res.leakIndices.length; li++) {
              const idx = res.leakIndices[li];
              mappedLeaks[li] = (block.y + Math.floor(idx / g.width)) * width + block.x + (idx % g.width);
            }
            tile = {
              stack: evalLocal,
              cells,
              solidProof: proof,
              fullyProven: proof?.every(v => v !== 0),
              covered: res.covered,
              leaks: res.leaks,
              exposed: res.exposed,
              visible: res.visible,
              loss: res.loss,
              leakIndices: mappedLeaks
            };
          }
        } else {
          const pixels = new Uint8Array(g.zone.length * 4);
          if (evalLocal.length) composite(evalLocal, g, pixels);
          tile = { stack: evalLocal, cells, covered: 0, leaks: 0, exposed: 0, visible: 0, loss: 0, leakIndices: [] };
          for (let i = 0; i < cells.length; i++) {
            const k = i * 4, a = pixels[k + 3];
            if (!g.zone[i]) { if (a >= 8) return 'outside'; continue; }
            if (g.zone[i] === 2) { cells[i] = 3; continue; }
            const r = pixels[k], green = pixels[k + 1], b = pixels[k + 2];
            const lo = Math.min(r, green, b), chroma = Math.max(r, green, b) - lo;
            if (cyan && (Math.min(green, b) - r) * a > cyan * 255) return 'color';
            const solid = white ? a >= 245 && 255 - lo <= threshold && chroma <= Math.max(8, threshold)
                              : isSolidBlack(r, green, b, a, threshold);
            const leak = white ? a >= 24 && (255 - lo > threshold + 8 || chroma > Math.max(8, threshold) + 4)
                             : isColorLeak(r, green, b, a, threshold);
            if (g.zone[i] === 3) {
              const fgFlags = white ? 0 : visibleFlags(r, green, b, a, threshold, undefined, 0);
              if (leak) {
                tile.leaks++;
                tile.leakIndices.push((block.y + Math.floor(i / g.width)) * width + block.x + i % g.width);
              }
              if (fgFlags) tile.visible++;
              cells[i] = leak || fgFlags ? 4 : solid ? 2 : 0;
              continue;
            }
            const flags = white ? 0 : visibleFlags(r, green, b, a, threshold, bg, k);
            if (solid) tile.covered++;
            if (leak) {
              tile.leaks++;
              tile.leakIndices.push((block.y + Math.floor(i / g.width)) * width + block.x + i % g.width);
            }
            if (bg) {
              const high = Math.max(bg[k], bg[k + 1], bg[k + 2]);
              const strength = Math.max(high - threshold, high - Math.min(bg[k], bg[k + 1], bg[k + 2])) / 255;
              tile.loss += (strength * (1 - a / 255)) ** 2;
            }
            if (flags) tile.visible++;
            if (white ? a < 245 : isExposed(flags)) tile.exposed++;
            const cellVal = solid ? 2 : leak || flags ? 4 : 1;
            if (strictPixelLock && before && before.cells[i] === 2 && cellVal !== 2) return 'noGain';
            cells[i] = cellVal;
          }
        }
      }

      tiles.push(tile!);
      covered += tile!.covered;
      leaks += tile!.leaks;
      exposed += tile!.exposed;
      visible += tile!.visible;
      loss += tile!.loss;
      if (lockCoverage && effectiveFloorCells !== undefined && covered + remainingZone1[index] < effectiveFloorCells) {
        return 'noGain';
      }
      if (prior && leakBudget !== undefined && leaks > leakBudget) return preserveWhiteArtifacts ? 'noGain' : 'color';
      if (preserveWhiteArtifacts && exposed > prior!.result.exposedSamples) return 'noGain';
      if (prior && !white && visible > visibleBudget) return 'color';
      if (performance.now() - last > 40) { await yieldTask(); last = performance.now(); }
    }

    if (!covered) return 'empty';
    if (lockCoverage && effectiveFloorCells !== undefined && covered < effectiveFloorCells) return 'noGain';
    if (!white && (maxLeakRatio <= 0 ? leaks > 0 : leaks / total > maxLeakRatio)) return 'color';
    if (prior && lockCoverage && !allowLeakHeadroom && leaks > prior.result.leakSamples) return 'color';
    let largestLeakArea = 0;
    if (leaks) {
      const pending = new Uint8Array(zone.length);
      for (const tile of tiles) for (const i of tile.leakIndices) pending[i] = 1;
      for (const tile of tiles) for (const i of tile.leakIndices) {
        if (!pending[i]) continue;
        const queue = [i]; pending[i] = 0;
        for (let j = 0; j < queue.length; j++) {
          const k = queue[j];
          for (let dy = -width; dy <= width; dy += width) for (let dx = -1; dx <= 1; dx++) {
            const n = k + dy + dx;
            if (pending[n]) { pending[n] = 0; queue.push(n); }
          }
        }
        largestLeakArea = Math.max(largestLeakArea, queue.length * step * step);
        if (!white && largestLeakArea >= MAX_PATCH) return 'color';
      }
    }
    const result: BlackFillV2Result = {
      white,
      decorations: stack.slice().reverse().map(layer),
      originalLayerCount: stack.length,
      coveredRatio: covered / total,
      verification: { scale: 8, covered, total, ...(excludedBoundary ? { excludedBoundary } : {}) },
      spillSamples: 0,
      leakSamples: leaks,
      leakRatio: leaks / total,
      visibleColorSamples: white ? leaks : visible,
      exposedSamples: exposed,
      backgroundLoss: loss / total,
      largestLeakArea
    };
    if(white){
      let fullCovered=covered;
      for(const [t,i] of whiteBoundary)if(tiles[t].cells[i]===2)fullCovered++;
      result.verification!.fullCovered=fullCovered;
    }
    return { result, stack, tiles };
  }

  // Shared 4x grid & blocks for fast redundancy ranking AND incremental compact pre-screening.
  interface Screen4Tile { stack: Pose[]; cells: Uint8Array; covered: number; leaks: number; visible: number }
  interface Screen4State { stack: Pose[]; tiles: Screen4Tile[]; covered: number; leaks: number; visible: number }
  let screen4: {
    grid: Grid;
    blocks: { x: number; y: number; grid: Grid }[];
    remainingZone1: Int32Array;
    tileBgs: (Float32Array | undefined | null)[];
    prior: Screen4State | null;
    lastPassed: Screen4State | null;
  } | null = null;

  function ensureScreen4() {
    if (screen4) return screen4;
    const g4 = precisionGrid(shape, 4);
    if (boundarySpec) markUnreachableBoundary(g4, shape, boundarySpec);
    const b4: { x: number; y: number; grid: Grid }[] = [];
    const cap4: number[] = [];
    for (let y = 0; y < g4.height; y += tileSize) for (let x = 0; x < g4.width; x += tileSize) {
      const w = Math.min(g4.width - x, tileSize);
      const h = Math.min(g4.height - y, tileSize);
      const z = new Uint8Array(w * h);
      for (let r = 0; r < h; r++) z.set(g4.zone.subarray((y + r) * g4.width + x, (y + r) * g4.width + x + w), r * w);
      let cap = 0;
      for (let i = 0; i < z.length; i++) if (z[i] === 1) cap++;
      cap4.push(cap);
      b4.push({ x, y, grid: { width: w, height: h, x: g4.x + x * g4.step, y: g4.y + y * g4.step, step: g4.step, zone: z, total: 0 } });
    }
    const rem4 = new Int32Array(b4.length);
    for (let i = b4.length - 2; i >= 0; i--) rem4[i] = rem4[i + 1] + cap4[i + 1];
    screen4 = { grid: g4, blocks: b4, remainingZone1: rem4, tileBgs: new Array(b4.length).fill(null), prior: null, lastPassed: null };
    return screen4;
  }

  // Lightweight 2x grid & blocks for fast redundancy ranking (~317ms vs 4.3s on 8x).
  let blocks2: { x: number; y: number; grid: Grid }[] | null = null;
  let g2Step = 0;

  function ensureBlocks2() {
    if (blocks2) return blocks2;
    const g2 = precisionGrid(shape, 2);
    if (boundarySpec) markUnreachableBoundary(g2, shape, boundarySpec);
    g2Step = g2.step;
    const list: { x: number; y: number; grid: Grid }[] = [];
    for (let y = 0; y < g2.height; y += tileSize) for (let x = 0; x < g2.width; x += tileSize) {
      const w = Math.min(g2.width - x, tileSize);
      const h = Math.min(g2.height - y, tileSize);
      const z = new Uint8Array(w * h);
      for (let r = 0; r < h; r++) z.set(g2.zone.subarray((y + r) * g2.width + x, (y + r) * g2.width + x + w), r * w);
      list.push({ x, y, grid: { width: w, height: h, x: g2.x + x * g2.step, y: g2.y + y * g2.step, step: g2.step, zone: z, total: 0 } });
    }
    blocks2 = list;
    return blocks2;
  }

  // A newly prepended layer can only contribute unique samples in tiles
  // touched by its footprint. Limit the post-batch ranking to those tiles;
  // all intersecting existing layers still participate in the same calculation.
  // Only the requested prefix has complete counts when prefixCount is given.
  function rankRedundancy(checked: Checked, prefixCount = checked.stack.length): RedundancyReport {
    const allBlocks = ensureBlocks2();
    const boxes = checked.stack.map(bounds);
    const prefix = prefixCount < boxes.length ? boxes.slice(0, prefixCount) : null;
    const useBlocks = prefix ? allBlocks.filter(b => tileIntersectsAny(b.grid, g2Step, prefix)) : allBlocks;
    const useTiles: { stack: Pose[] }[] = new Array(useBlocks.length);
    for (let t = 0; t < useBlocks.length; t++) {
      const g = useBlocks[t].grid;
      const gRight = g.x + g.width * g2Step;
      const gBottom = g.y + g.height * g2Step;
      const local: Pose[] = [];
      for (let i = 0; i < checked.stack.length; i++) {
        const b = boxes[i];
        if (b.left <= gRight && b.right >= g.x && b.top <= gBottom && b.bottom >= g.y) {
          local.push(checked.stack[i]);
        }
      }
      useTiles[t] = { stack: local };
    }
    const wasm = getBlackFillWasmSync();
    if (wasm) {
      const rep = wasm.rankTilesRedundancy(useBlocks, useTiles, checked.stack, white, threshold);
      return { ...rep, gridScale: 2 };
    }
    const count = checked.stack.length;
    const soleSolid = new Uint32Array(count);
    const soleMask = new Uint32Array(count);
    const whiteChroma = Math.max(8, threshold);
    const solidRemainLimit = 10 / 255;
    const refIndices = new Map<Pose, number[]>();
    for (let i = 0; i < count; i++) {
      const p = checked.stack[i];
      let arr = refIndices.get(p);
      if (!arr) { arr = []; refIndices.set(p, arr); }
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
          const r = rgba[0], gr = rgba[1], b = rgba[2], a = rgba[3];
          const lo = Math.min(r, gr, b), hi = Math.max(r, gr, b), chroma = hi - lo;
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
            const r = rgba[0], gr = rgba[1], b = rgba[2], a = rgba[3];
            const lo = Math.min(r, gr, b), hi = Math.max(r, gr, b), chroma = hi - lo;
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
        else if (solidCount[i] === 0 && semiCount[i] === 1 && semiRemain[i] <= solidRemainLimit + 1e-4 && soleSemiOwner[i] >= 0) {
          soleSolid[soleSemiOwner[i]]++;
        }
        if (solidAboveColor && soleMaskOwner && highestColor[i] >= 0 && solidAboveColor[i] === 1 && soleMaskOwner[i] >= 0) {
          soleMask[soleMaskOwner[i]]++;
        }
      }
    }
    return { soleSolid, soleMask, gridScale: 2 };
  }

  // Exact-grid redundancy for a small candidate group. Only tiles that
  // actually contain one of those poses can contribute to its counts.
  // The rest of the verified raster remains untouched.
  function rankCandidateRedundancy(checked: Checked, indices: readonly number[]): RedundancyReport | null {
    const wasm = getBlackFillWasmSync();
    if (!wasm || !indices.length || indices.length > 16 ||
      indices.some(index => !Number.isInteger(index) || index < 0 || index >= checked.stack.length)) return null;
    const candidates = new Set(indices.map(index => checked.stack[index]));
    const localBlocks: typeof blocks = [];
    const localTiles: Tile[] = [];
    for (let t = 0; t < checked.tiles.length; t++) {
      const tile = checked.tiles[t];
      if (!tile.stack.some(pose => candidates.has(pose))) continue;
      localBlocks.push(blocks[t]);
      localTiles.push(tile);
      if (localTiles.length > 128) return null;
    }
    if (!localTiles.length) return null;
    const report = wasm.rankTilesRedundancy(localBlocks, localTiles, checked.stack, white, threshold);
    return { ...report, gridScale: 8 };
  }

  function mask(checked: Checked) {
    const cells = new Uint8Array(zone.length);
    blocks.forEach(({ x, y, grid: g }, i) => {
      for (let r = 0; r < g.height; r++) cells.set(checked.tiles[i].cells.subarray(r * g.width, (r + 1) * g.width), (y + r) * width + x);
    });
    return cells;
  }

  // A coarse white preview can hide a cyan fringe straddling a pocket.
  // Move each pose toward its nearest pocket, preserving local overlaps.
  // If shrinking still leaks cyan, salvage by stripping cyan-offending layers.
  async function checkSeed(stack: Pose[], prior?: Checked, compact = false, strictWhiteArtifacts = false) {
    const initial = await check(stack, prior, compact, undefined, strictWhiteArtifacts);
    if (prior || !stack.length || !cyan || initial !== 'color') return initial;
    for (const scale of [0.985, 0.94, 0.84, 0.7]) {
      const trial = stack.map(p => {
        const f = nearestFocus(p, shape);
        return place(p.m, { x: f.x + scale * (p.x - f.x), y: f.y + scale * (p.y - f.y) },
          p.sx * scale, p.sy * scale, p.deg * Math.PI / 180, { x: 0, y: 0 });
      });
      const verified = await check(trial, prior, compact);
      if (typeof verified !== 'string') return verified;
    }
    const salvageGrid = width * height > 4_000_000 ? precisionGrid(shape, 4) : grid;
    const salvaged = screenFan(stack, salvageGrid, Math.max(9, Math.floor(cyan * 0.75)));
    if (salvaged.length) {
      const verified = await check(salvaged, prior, compact);
      if (typeof verified !== 'string') return verified;
    }
    return initial;
  }

  async function eval4xStack(
    stack: Pose[],
    lockPrior: Screen4State | null,
    enforceLock = true,
    floorCells4?: number,
    leakCap4?: number,
    visibleCap4?: number
  ): Promise<Screen4State | null> {
    const s4 = ensureScreen4();
    const { blocks: b4, tileBgs: bg4, grid: g4, remainingZone1: rem4 } = s4;
    const strictLock = false;
    const dirtyBoxes = lockPrior ? computeDirtyBoxes(lockPrior.stack, stack) : null;
    const boxes = dirtyBoxes === null ? stack.map(bounds) : null;
    const tiles: Screen4Tile[] = [];
    let covered = 0;
    let leaks = 0;
    let visible = 0;
    const wasm = getBlackFillWasmSync();
    for (let index = 0; index < b4.length; index++) {
      const g = b4[index].grid;
      const before = lockPrior?.tiles[index];
      let tile = before;
      let needsEval = false;
      let local: Pose[] | undefined;
      if (dirtyBoxes !== null && before) {
        if (tileIntersectsAny(g, g4.step, dirtyBoxes)) {
          const gRight = g.x + g.width * g4.step;
          const gBottom = g.y + g.height * g4.step;
          local = [];
          for (let i = 0; i < stack.length; i++) {
            const p = stack[i];
            const b = bounds(p);
            if (b.left <= gRight && b.right >= g.x && b.top <= gBottom && b.bottom >= g.y) local.push(p);
          }
          if (local.length !== before.stack.length || !local.every((p, i) => p === before.stack[i])) needsEval = true;
        }
      } else {
        const gRight = g.x + g.width * g4.step;
        const gBottom = g.y + g.height * g4.step;
        local = [];
        const bList = boxes!;
        for (let i = 0; i < stack.length; i++) {
          const b = bList[i];
          if (b.left <= gRight && b.right >= g.x && b.top <= gBottom && b.bottom >= g.y) local.push(stack[i]);
        }
        if (!before || local.length !== before.stack.length || !local.every((p, i) => p === before.stack[i])) needsEval = true;
      }
      if (needsEval) {
        const evalLocal = local!;
        let bg = bg4[index];
        if (bg === null) {
          bg = white ? undefined : await backdropForTile(g, () => undefined);
          bg4[index] = bg;
        }
        const cells = new Uint8Array(g.zone.length);
        if (!evalLocal.length && !bg && transparentThreshold && !strictLock) {
          tile = transparentTile(g, white, cells, evalLocal);
        } else if (wasm) {
          const res = wasm.evalPrecisionTile(evalLocal, g, bg, white, threshold, cyan, strictLock, before?.cells, cells);
          if (res.status !== 0) return null;
          tile = { stack: evalLocal, cells, covered: res.covered, leaks: res.leaks, visible: res.visible };
        } else {
          const pixels = new Uint8Array(g.zone.length * 4);
          if (evalLocal.length) composite(evalLocal, g, pixels);
          let tCovered = 0, tLeaks = 0, tVisible = 0;
          for (let i = 0; i < cells.length; i++) {
            const k = i * 4, a = pixels[k + 3];
            if (!g.zone[i]) { if (a >= 8) return null; continue; }
            if (g.zone[i] === 2) { cells[i] = 3; continue; }
            const r = pixels[k], green = pixels[k + 1], b = pixels[k + 2];
            const lo = Math.min(r, green, b), chroma = Math.max(r, green, b) - lo;
            if (cyan && (Math.min(green, b) - r) * a > cyan * 255) return null;
            const solid = white ? a >= 245 && 255 - lo <= threshold && chroma <= Math.max(8, threshold)
                              : isSolidBlack(r, green, b, a, threshold);
            const leak = white ? a >= 24 && (255 - lo > threshold + 8 || chroma > Math.max(8, threshold) + 4)
                             : isColorLeak(r, green, b, a, threshold);
            if (g.zone[i] === 3) {
              const fgFlags = white ? 0 : visibleFlags(r, green, b, a, threshold, undefined, 0);
              if (leak) tLeaks++;
              if (fgFlags) tVisible++;
              cells[i] = leak || fgFlags ? 4 : solid ? 2 : 0;
              continue;
            }
            const flags = white ? 0 : visibleFlags(r, green, b, a, threshold, bg, k);
            if (solid) tCovered++;
            if (leak) tLeaks++;
            if (flags) tVisible++;
            const cellVal = solid ? 2 : leak || flags ? 4 : 1;
            if (strictLock && before && before.cells[i] === 2 && cellVal !== 2) return null;
            cells[i] = cellVal;
          }
          tile = { stack: evalLocal, cells, covered: tCovered, leaks: tLeaks, visible: tVisible };
        }
      }
      tiles.push(tile!);
      covered += tile!.covered;
      leaks += tile!.leaks;
      visible += tile!.visible;
      if (enforceLock && lockPrior) {
        if (floorCells4 !== undefined && covered + rem4[index] < floorCells4) return null;
        if (leaks > (leakCap4 ?? lockPrior.leaks) || (!white && visible > (visibleCap4 ?? lockPrior.visible))) return null;
      }
    }
    if (enforceLock && floorCells4 !== undefined && covered < floorCells4) return null;
    return { stack, tiles, covered, leaks, visible };
  }

  async function prescreenCompact(
    stack: Pose[],
    prior: Checked,
    compactMaxDropRatio = 0,
    compactFloorRatio?: number
  ): Promise<boolean> {
    if (!stack.length || stack.length >= prior.stack.length) return false;
    for (const p of stack) if (!safe.has(p)) {
      if (!contained(p, shape)) return false;
      safe.add(p);
    }
    const s4 = ensureScreen4();
    if (!s4.prior || s4.prior.stack !== prior.stack) {
      if (s4.lastPassed && s4.lastPassed.stack === prior.stack) {
        s4.prior = s4.lastPassed;
      } else {
        const synced = await eval4xStack(prior.stack, s4.prior, false);
        if (!synced) return true;
        s4.prior = synced;
      }
    }
    let floorCells4: number | undefined;
    let leakCap4: number | undefined;
    let visibleCap4: number | undefined;
    if (compactMaxDropRatio > 0) {
      const targetRatio = compactFloorRatio !== undefined
        ? Math.min(prior.result.coveredRatio, compactFloorRatio)
        : prior.result.coveredRatio - compactMaxDropRatio;
      const allowedDrop4 = Math.ceil(s4.grid.total * (compactMaxDropRatio * 1.15)) + 8;
      const floorFromPeak = Math.floor(s4.grid.total * targetRatio) - Math.ceil(s4.grid.total * compactMaxDropRatio * 0.15) - 8;
      floorCells4 = Math.max(1, Math.min(s4.prior.covered - allowedDrop4, floorFromPeak));
    } else {
      floorCells4 = Math.max(1, s4.prior.covered - 8);
    }
    if (!white && maxLeakRatio > 0) {
      const allowed4 = Math.ceil(s4.grid.total * maxLeakRatio * 1.15) + 4;
      leakCap4 = Math.max(s4.prior.leaks, allowed4);
      visibleCap4 = Math.max(s4.prior.visible, allowed4);
    }
    const next = await eval4xStack(stack, s4.prior, true, floorCells4, leakCap4, visibleCap4);
    if (next) {
      s4.lastPassed = next;
      return true;
    }
    return false;
  }

  return { grid, check, checkSeed, prescreenCompact, rankRedundancy, rankCandidateRedundancy, mask };
}
