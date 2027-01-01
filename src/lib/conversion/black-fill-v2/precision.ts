import { largestLeakArea as measureLargestLeak } from './largestLeakArea';
import { getBlackFillWasmSync } from './wasmKernel';
import { contained, layer, place, sample } from './compositor';
import { MAX_LEAK, MAX_PATCH } from './qualityValidator';
import { makeGrid, nearestFocus } from './shapeAnalysis';
import { resolveMaxOutsideCyan, isTightAngularThirdPocket } from './whiteFillGeometry';
import { createBackdropSampler } from './backdrop';
import { computeBoundarySpec, markUnreachableBoundary } from './reachability';
import { screenFan } from './whiteFan';
import { boxesOverlap, poseBounds, posesIntersectingTile, tileIntersectsAny } from './poseBounds';
import {
  computeDirtyBoxes,
  selectDirtyTilePoses,
  sliceGridTiles,
  type GridTileBlock
} from './precisionGridTiles';
import {
  evaluatePrecisionTile,
  rankRedundancyTs,
  type PrecisionTileResult
} from './precisionTileEval';
import type { BlackFillV2Result, FillRequest, Grid, Material, Pose, Shape } from './types';

export function precisionGrid(shape: Shape, scale: 1 | 2 | 4 | 8) {
  const step = Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320));
  return makeGrid(shape.polygon, shape.dumps ?? shape.dump, step / scale);
}

export type Rejection = 'limit' | 'outside' | 'color' | 'noGain' | 'empty';
type Tile = PrecisionTileResult;

export interface Checked {
  stack: Pose[];
  tiles: Tile[];
  result: BlackFillV2Result;
}

/**
 * The normal compact policy allows silhouette-preserving reshuffles.
 * New weak-white deletion batches have a stricter contract: never lose
 * an old solid sample or introduce a new visible/colour sample. Unchanged
 * tiles share their cells, so they require no scan.
 */
export function preservesWhiteCells(before: Checked, after: Checked) {
  if (before.tiles.length !== after.tiles.length) return false;
  for (let i = 0; i < before.tiles.length; i++) {
    const a = before.tiles[i].cells;
    const b = after.tiles[i].cells;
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

/** Conservative support overlap, including the bilinear sampling fringe. */
export function posesMayOverlap(a: Pose, b: Pose): boolean {
  return boxesOverlap(poseBounds(a), poseBounds(b));
}

/**
 * A successfully verified partial black seed may be followed immediately
 * by a materially stronger coarse seed. A rejection or small gain falls
 * back to the normal alternating local refinement schedule.
 */
export function shouldPreferCoarseSeed(
  white: boolean,
  previousIncomingImproved: boolean,
  bestCoverage: number | undefined,
  pendingCoverage: number | undefined
): boolean {
  return (
    !white &&
    previousIncomingImproved &&
    bestCoverage !== undefined &&
    pendingCoverage !== undefined &&
    pendingCoverage > bestCoverage + 0.03
  );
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
  const minRatio =
    locked && compactFloorRatio !== undefined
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
    const leakImproved =
      next.leakSamples < old.leakSamples ||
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
  yieldTask: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 0))
) {
  const grid = precisionGrid(shape, 8);
  const threshold = request.options.blackThreshold;
  const white = !!request.whiteCamp;
  const transparentThreshold = Number.isFinite(threshold) && threshold >= 0 && threshold <= 0x7fffffff;
  const cyan = resolveMaxOutsideCyan(
    threshold,
    request.whiteCamp === 'third' && request.options.concentrateCyan !== false
  );
  const maxLeakRatio = Math.max(0, request.options.maxLeakRatio ?? MAX_LEAK);
  const boundarySpec = pool?.length
    ? computeBoundarySpec(pool, white, threshold, request.options.minDecoScale, shape.extent)
    : null;
  const excludedBoundary = boundarySpec ? markUnreachableBoundary(grid, shape, boundarySpec) : 0;
  const { step, width, height, zone, total } = grid;
  const cacheSolid =
    request.whiteCamp === 'third' &&
    Number.isInteger(threshold) &&
    threshold >= 0 &&
    threshold <= 255 &&
    (request.options.maxLayerCount ?? request.options.preferredLayerCount) >= 900 &&
    zone.length <= 12_000_000 &&
    isTightAngularThirdPocket(shape, threshold, request.options.concentrateCyan !== false);

  const { blocks, remainingZone1 } = sliceGridTiles(grid, tileSize);
  const whiteBoundary: [number, number][] = [];
  if (white && excludedBoundary) {
    blocks.forEach(({ grid: g }, t) => {
      for (let i = 0; i < g.zone.length; i++) if (g.zone[i] === 3) whiteBoundary.push([t, i]);
    });
  }
  const backdropForTile = createBackdropSampler(request, threshold >= 0);
  const tileBgs: (Float32Array | undefined | null)[] = new Array(blocks.length).fill(null);
  const safe = new WeakSet<Pose>();

  const outsideRows = new Map<number, number[]>();
  function spillsWhite(p: Pose) {
    const box = poseBounds(p);
    const left = Math.max(0, Math.floor((box.left - grid.x) / step));
    const right = Math.min(width, Math.ceil((box.right - grid.x) / step));
    const top = Math.max(0, Math.floor((box.top - grid.y) / step));
    const bottom = Math.min(height, Math.ceil((box.bottom - grid.y) / step));
    const rgba = new Float64Array(4);
    for (let y = top; y < bottom; y++) {
      let spans = outsideRows.get(y);
      if (!spans) {
        spans = [];
        for (let x = 0; x < width; ) {
          if (zone[y * width + x]) {
            x++;
            continue;
          }
          spans.push(x);
          while (x < width && !zone[y * width + x]) x++;
          spans.push(x);
        }
        outsideRows.set(y, spans);
      }
      const dy = grid.y + (y + 0.5) * step - p.y;
      for (let i = 0; i < spans.length; i += 2) {
        const end = Math.min(right, spans[i + 1]);
        for (let x = Math.max(left, spans[i]); x < end; x++) {
          const dx = grid.x + (x + 0.5) * step - p.x;
          sample(
            p.m,
            (dx * p.cos + dy * p.sin) / p.sx - p.m.originX - 0.5,
            (dy * p.cos - dx * p.sin) / p.sy - p.m.originY - 0.5,
            rgba
          );
          if (rgba[3] > 0) return true;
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
    for (const p of stack) {
      if (!safe.has(p)) {
        if (!contained(p, shape)) return 'outside';
        if (white && spillsWhite(p)) return 'outside';
        safe.add(p);
      }
    }
    const lockCoverage = !!(
      prior && (compact || (!white && prior.result.coveredRatio >= request.options.targetCoverage))
    );
    const effectiveFloorCells = lockCoverage
      ? (compactFloorCells ?? (prior!.result.verification?.covered ?? 0))
      : undefined;
    if (lockCoverage && stack.length >= prior!.stack.length) return 'noGain';

    const dirtyBoxes = prior ? computeDirtyBoxes(prior.stack, stack) : null;
    const boxes = dirtyBoxes === null ? stack.map(poseBounds) : null;
    const tiles: Tile[] = [];
    let covered = 0;
    let leaks = 0;
    let exposed = 0;
    let visible = 0;
    let loss = 0;
    let last = performance.now();
    const allowLeakHeadroom = !white && lockCoverage && maxLeakRatio > 0;
    const allowedLeaks = maxLeakRatio <= 0 ? 0 : Math.floor(total * maxLeakRatio);
    const preserveWhiteArtifacts = white && strictWhiteArtifacts && !!prior;
    const leakBudget =
      !preserveWhiteArtifacts && (!lockCoverage || allowLeakHeadroom) && prior
        ? Math.max(prior.result.leakSamples, allowedLeaks)
        : prior?.result.leakSamples;
    const visibleBudget =
      !white && (!lockCoverage || allowLeakHeadroom) && prior
        ? Math.max(prior.result.visibleColorSamples ?? 0, allowedLeaks)
        : (prior?.result.visibleColorSamples ?? 0);

    const evalCtx = {
      white,
      threshold,
      cyan,
      transparentThreshold,
      strictPixelLock: false,
      trackLeakIndices: true,
      trackLossAndExposed: true,
      gridWidth: width,
      cacheSolidProof: cacheSolid && stack.length >= 550
    };

    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index];
      const before = prior?.tiles[index];
      const local = selectDirtyTilePoses(stack, before?.stack, dirtyBoxes, boxes, block.grid, step);
      let tile = before;

      if (local !== null) {
        let bg = tileBgs[index];
        if (bg === null) {
          bg = white ? undefined : await backdropForTile(block.grid, () => undefined);
          tileBgs[index] = bg;
        }
        const evaluated = evaluatePrecisionTile(local, block, bg, before, evalCtx);
        if (typeof evaluated === 'string') return evaluated;
        tile = evaluated;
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
      if (prior && leakBudget !== undefined && leaks > leakBudget) {
        return preserveWhiteArtifacts ? 'noGain' : 'color';
      }
      if (preserveWhiteArtifacts && exposed > prior!.result.exposedSamples) return 'noGain';
      if (prior && !white && visible > visibleBudget) return 'color';
      if (performance.now() - last > 40) {
        await yieldTask();
        last = performance.now();
      }
    }

    if (!covered) return 'empty';
    if (lockCoverage && effectiveFloorCells !== undefined && covered < effectiveFloorCells) return 'noGain';
    if (!white && (maxLeakRatio <= 0 ? leaks > 0 : leaks / total > maxLeakRatio)) return 'color';
    if (prior && lockCoverage && !allowLeakHeadroom && leaks > prior.result.leakSamples) return 'color';

    let largestLeakArea = 0;
    if (leaks) {
      const pending = new Uint8Array(zone.length);
      for (const tile of tiles) for (const i of tile.leakIndices) pending[i] = 1;
      largestLeakArea = measureLargestLeak(pending, width, step, tiles, white ? Infinity : MAX_PATCH);
      if (!white && largestLeakArea >= MAX_PATCH) return 'color';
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
    if (white) {
      let fullCovered = covered;
      for (const [t, i] of whiteBoundary) if (tiles[t].cells[i] === 2) fullCovered++;
      result.verification!.fullCovered = fullCovered;
    }
    return { result, stack, tiles };
  }

  interface Screen4Tile {
    stack: Pose[];
    cells: Uint8Array;
    covered: number;
    leaks: number;
    visible: number;
  }
  interface Screen4State {
    stack: Pose[];
    tiles: Screen4Tile[];
    covered: number;
    leaks: number;
    visible: number;
  }
  let screen4: {
    grid: Grid;
    blocks: GridTileBlock[];
    remainingZone1: Int32Array;
    tileBgs: (Float32Array | undefined | null)[];
    prior: Screen4State | null;
    lastPassed: Screen4State | null;
  } | null = null;

  function ensureScreen4() {
    if (screen4) return screen4;
    const g4 = precisionGrid(shape, 4);
    if (boundarySpec) markUnreachableBoundary(g4, shape, boundarySpec);
    const { blocks: b4, remainingZone1: rem4 } = sliceGridTiles(g4, tileSize);
    screen4 = {
      grid: g4,
      blocks: b4,
      remainingZone1: rem4,
      tileBgs: new Array(b4.length).fill(null),
      prior: null,
      lastPassed: null
    };
    return screen4;
  }

  let blocks2: GridTileBlock[] | null = null;
  let g2Step = 0;

  function ensureBlocks2() {
    if (blocks2) return blocks2;
    const g2 = precisionGrid(shape, 2);
    if (boundarySpec) markUnreachableBoundary(g2, shape, boundarySpec);
    g2Step = g2.step;
    blocks2 = sliceGridTiles(g2, tileSize).blocks;
    return blocks2;
  }

  function rankRedundancy(checked: Checked, prefixCount = checked.stack.length): RedundancyReport {
    const allBlocks = ensureBlocks2();
    const boxes = checked.stack.map(poseBounds);
    const prefix = prefixCount < boxes.length ? boxes.slice(0, prefixCount) : null;
    const useBlocks = prefix ? allBlocks.filter((b) => tileIntersectsAny(b.grid, g2Step, prefix)) : allBlocks;
    const useTiles: { stack: Pose[] }[] = new Array(useBlocks.length);
    for (let t = 0; t < useBlocks.length; t++) {
      useTiles[t] = { stack: posesIntersectingTile(checked.stack, boxes, useBlocks[t].grid, g2Step) };
    }
    const wasm = getBlackFillWasmSync();
    if (wasm) {
      const rep = wasm.rankTilesRedundancy(useBlocks, useTiles, checked.stack, white, threshold);
      return { ...rep, gridScale: 2 };
    }
    return { ...rankRedundancyTs(useBlocks, useTiles, checked.stack, white, threshold), gridScale: 2 };
  }

  function rankCandidateRedundancy(checked: Checked, indices: readonly number[]): RedundancyReport | null {
    const wasm = getBlackFillWasmSync();
    if (
      !wasm ||
      !indices.length ||
      indices.length > 16 ||
      indices.some((index) => !Number.isInteger(index) || index < 0 || index >= checked.stack.length)
    ) {
      return null;
    }
    const candidates = new Set(indices.map((index) => checked.stack[index]));
    const localBlocks: GridTileBlock[] = [];
    const localTiles: Tile[] = [];
    for (let t = 0; t < checked.tiles.length; t++) {
      const tile = checked.tiles[t];
      if (!tile.stack.some((pose) => candidates.has(pose))) continue;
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
      for (let r = 0; r < g.height; r++) {
        cells.set(checked.tiles[i].cells.subarray(r * g.width, (r + 1) * g.width), (y + r) * width + x);
      }
    });
    return cells;
  }

  async function checkSeed(stack: Pose[], prior?: Checked, compact = false, strictWhiteArtifacts = false) {
    const initial = await check(stack, prior, compact, undefined, strictWhiteArtifacts);
    if (prior || !stack.length || !cyan || initial !== 'color') return initial;
    for (const scale of [0.985, 0.94, 0.84, 0.7]) {
      const trial = stack.map((p) => {
        const f = nearestFocus(p, shape);
        return place(
          p.m,
          { x: f.x + scale * (p.x - f.x), y: f.y + scale * (p.y - f.y) },
          p.sx * scale,
          p.sy * scale,
          (p.deg * Math.PI) / 180,
          { x: 0, y: 0 }
        );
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
    const dirtyBoxes = lockPrior ? computeDirtyBoxes(lockPrior.stack, stack) : null;
    const boxes = dirtyBoxes === null ? stack.map(poseBounds) : null;
    const tiles: Screen4Tile[] = [];
    let covered = 0;
    let leaks = 0;
    let visible = 0;

    const evalCtx = {
      white,
      threshold,
      cyan,
      transparentThreshold,
      strictPixelLock: false,
      trackLeakIndices: false,
      trackLossAndExposed: false,
      gridWidth: g4.width,
      cacheSolidProof: false
    };

    for (let index = 0; index < b4.length; index++) {
      const block = b4[index];
      const before = lockPrior?.tiles[index];
      const local = selectDirtyTilePoses(stack, before?.stack, dirtyBoxes, boxes, block.grid, g4.step);
      let tile = before;

      if (local !== null) {
        let bg = bg4[index];
        if (bg === null) {
          bg = white ? undefined : await backdropForTile(block.grid, () => undefined);
          bg4[index] = bg;
        }
        const evaluated = evaluatePrecisionTile(local, block, bg, before, evalCtx);
        if (typeof evaluated === 'string') return null;
        tile = {
          stack: evaluated.stack,
          cells: evaluated.cells,
          covered: evaluated.covered,
          leaks: evaluated.leaks,
          visible: evaluated.visible
        };
      }

      tiles.push(tile!);
      covered += tile!.covered;
      leaks += tile!.leaks;
      visible += tile!.visible;
      if (enforceLock && lockPrior) {
        if (floorCells4 !== undefined && covered + rem4[index] < floorCells4) return null;
        if (leaks > (leakCap4 ?? lockPrior.leaks) || (!white && visible > (visibleCap4 ?? lockPrior.visible))) {
          return null;
        }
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
    for (const p of stack) {
      if (!safe.has(p)) {
        if (!contained(p, shape)) return false;
        safe.add(p);
      }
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
      const targetRatio =
        compactFloorRatio !== undefined
          ? Math.min(prior.result.coveredRatio, compactFloorRatio)
          : prior.result.coveredRatio - compactMaxDropRatio;
      const allowedDrop4 = Math.ceil(s4.grid.total * (compactMaxDropRatio * 1.15)) + 8;
      const floorFromPeak =
        Math.floor(s4.grid.total * targetRatio) - Math.ceil(s4.grid.total * compactMaxDropRatio * 0.15) - 8;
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
