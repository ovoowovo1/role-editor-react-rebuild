import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { gapMap, propose } from './adaptiveFill';
import { findCurvedMaterials, planArcStrips } from './arcBands';
import { backdrop, backdropPixels } from './backdrop';
import { composite, contained, place, toWorld } from './compositor';
import { edgePlanner, findLongRims, findRims, rimFinisher } from './edgeBands';
import { closingBases } from './layoutGenerator';
import { optimizeLayout, repack } from './layoutOptimizer';
import { improves, type Checked, type RedundancyReport, type Rejection } from './precision';
import { isColorLeak, isSolidBlack, noExtraArtifacts, visibleCount, visibleFlags } from './qualityValidator';
import { cell, makeGrid } from './shapeAnalysis';
import { getBlackFillWasmSync } from './wasmKernel';
import type { Checkpoint, FillRequest, Grid, Material, Pose, Shape } from './types';

interface VerifierLike {
  grid: Grid;
  check(stack: Pose[], prior?: Checked, compact?: boolean, compactFloorCells?: number): Promise<Checked | Rejection>;
  checkSeed(stack: Pose[], prior?: Checked, compact?: boolean): Promise<Checked | Rejection>;
  prescreenCompact(stack: Pose[], prior: Checked, compactMaxDropRatio?: number, compactFloorRatio?: number): Promise<boolean>;
  mask(checked: Checked): Uint8Array;
}

const noopTick: Checkpoint = () => undefined;

function makeYieldTick(shouldAbort?: () => boolean): Checkpoint {
  let last = performance.now();
  const stopErr = new Error('CLEAN_REBUILD_ABORT');
  return () => {
    if (shouldAbort?.()) throw stopErr;
    const now = performance.now();
    if (now - last >= 24) {
      last = now;
      return new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => {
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
  const step = Math.max(1e-4, shape.extent / resolution);
  const grid = makeGrid(shape.polygon, shape.dumps ?? shape.dump, step);
  const srcG = shape.grid;
  const distance = Float32Array.from(grid.zone, (_, i) => {
    const p = cell(grid, i);
    const gx = Math.max(0, Math.min(srcG.width - 1, Math.floor((p.x - srcG.x) / srcG.step)));
    const gy = Math.max(0, Math.min(srcG.height - 1, Math.floor((p.y - srcG.y) / srcG.step)));
    return shape.distance[gx + gy * srcG.width] ?? 0;
  });
  const contrast = await backdrop(request, grid, noopTick);
  const backdropRgba = await backdropPixels(request, grid, noopTick);
  return { ...shape, grid, contrast, backdropRgba, distance };
}

interface CoarseEval {
  cells: Uint8Array;
  covered: number;
  total: number;
  leaks: number;
  spill: number;
  ratio: number;
}

function evalOnGrid(stack: readonly Pose[], shape: Shape, threshold: number): CoarseEval {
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

function filterValidPoses(stack: readonly Pose[], shape: Shape, minScale: number): Pose[] {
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

interface LocalBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  cx: number;
  cy: number;
  area: number;
}

function localPoseBounds(p: Pose): LocalBox {
  const m = p.m;
  const c = toWorld(p, { x: m.originX + m.width / 2, y: m.originY + m.height / 2 });
  const w = ((m.width + 1) * Math.abs(p.sx)) / 2;
  const h = ((m.height + 1) * Math.abs(p.sy)) / 2;
  const rx = Math.abs(p.cos) * w + Math.abs(p.sin) * h;
  const ry = Math.abs(p.sin) * w + Math.abs(p.cos) * h;
  return { left: c.x - rx, right: c.x + rx, top: c.y - ry, bottom: c.y + ry, cx: c.x, cy: c.y, area: rx * ry * 4 };
}

function localBoxDistance(a: LocalBox, b: LocalBox): number {
  const dx = Math.max(0, a.left - b.right, b.left - a.right);
  const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
  return Math.hypot(dx, dy);
}

/**
 * Freeze every layer outside `mutableIndices` and continuously optimize ONLY those
 * few surviving neighbors in exact top-down painter order using Rust WASM.
 * Zero collateral color leaks anywhere else in the layout.
 */
async function optimizeSubsetLayers(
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

  // The sweep registers pixel buffers, not the polygon geometry required by the native search.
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
        if (score > bestScore + 0.001) { bestScore = score; chosen = p; }
      }
      next[i] = chosen;
      wasm.optCommitLayer(gridId, chosen);
    }
    cur = next;
  }
  return cur;
}

export function preferRoyalCompactAffinity(best: Pick<Checked, 'stack' | 'result'>, maxDropRatio: number): boolean {
  const { stack, result } = best;
  return maxDropRatio === 0 && stack.length >= 80 && result.coveredRatio >= 0.9 && result.coveredRatio < 0.97 &&
    stack.every(pose => pose.m.part.code.startsWith('royal_'));
}

export interface ShrinkOptimizeHealParams {
  best: Checked;
  fineShape: Shape;
  shape: Shape;
  pool: Material[];
  verifier: VerifierLike;
  white: boolean;
  threshold: number;
  minScale: number;
  maxLeakRatio: number;
  compactMaxDropRatio: number;
  compactFloor: { cells?: number; ratio?: number };
  round: number;
  rankRedundancy?: (checked: Checked) => RedundancyReport;
  shouldAbort?: () => boolean;
}

/**
 * Fast batched Local WASM Neighborhood Absorb & 2-for-1 / 3-for-1 Continuous Refit:
 * keeps all unrelated layers byte-for-byte frozen so zero collateral leaks occur,
 * continuously optimizes only the 1..3 surviving neighbors (or replacement sprite),
 * and verifies each candidate through dirty-tile 4x prescreen -> 8x check.
 */
export async function runShrinkOptimizeHeal(params: ShrinkOptimizeHealParams): Promise<Checked | null> {
  const {
    best,
    fineShape,
    shape,
    pool,
    verifier,
    white,
    threshold,
    minScale,
    maxLeakRatio,
    compactMaxDropRatio,
    compactFloor,
    round,
    rankRedundancy,
    shouldAbort
  } = params;

  const stack = best.stack;
  if (white || stack.length <= 2 || shouldAbort?.()) return null;

  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const boxes = stack.map(localPoseBounds);
  const report = rankRedundancy ? rankRedundancy(best) : null;

  let victimOrder: number[];
  if (report) {
    victimOrder = stack
      .map((_, i) => i)
      .filter((i) => (report.soleSolid[i] ?? 0) <= 2500)
      .sort((a, b) => {
        const sa = (report.soleSolid[a] ?? 0) + (report.soleMask[a] ?? 0) * 2;
        const sb = (report.soleSolid[b] ?? 0) + (report.soleMask[b] ?? 0) * 2;
        return sa - sb || boxes[a].area - boxes[b].area;
      });
    if (!victimOrder.length) {
      victimOrder = stack.map((_, i) => i).sort((a, b) => boxes[a].area - boxes[b].area);
    }
  } else {
    victimOrder = stack.map((_, i) => i).sort((a, b) => boxes[a].area - boxes[b].area);
  }

  const compactRims = findRims(pool, false, threshold);
  const longRims = findLongRims(pool, false, threshold);
  const maxTrials = 16;
  const useAffinity = preferRoyalCompactAffinity(best, compactMaxDropRatio);
  const verifyTrial = async (candidate: Pose[], refitted = false) => {
    const pass = await verifier.prescreenCompact(candidate, best, compactMaxDropRatio, compactFloor.ratio);
    if (!pass || shouldAbort?.()) return null;
    const checked = await verifier.check(candidate, best, true, compactFloor.cells);
    if (typeof checked === 'string' || !improves(checked.result, best.result, 1, true, maxLeakRatio, 0, compactFloor.ratio)) return null;
    if ((refitted || useAffinity) && compactMaxDropRatio === 0 &&
      (!noExtraArtifacts(best.result, checked.result) || visibleCount(checked.result) > visibleCount(best.result))) return null;
    return checked;
  };

  for (let trial = 0; trial < maxTrials; trial++) {
    if (shouldAbort?.()) return null;
    const vIdx = victimOrder[(round * maxTrials + trial) % victimOrder.length];
    const vBox = boxes[vIdx];

    // Collect nearest surviving neighbors within a tight local radius.
    const neighborPairs: { idx: number; dist: number; overlap: boolean }[] = [];
    for (let i = 0; i < stack.length; i++) {
      if (i === vIdx) continue;
      const dist = localBoxDistance(vBox, boxes[i]);
      if (dist <= 0.65) {
        neighborPairs.push({ idx: i, dist, overlap: dist === 0 });
      }
    }
    if (!neighborPairs.length) continue;
    // Dense Royal layouts contain overlapping long materials. Rank their
    // candidate hosts by local geometric affinity rather than largest area.
    // Keep the established search for other materials and small budgets.
    if (useAffinity) {
      const affinity = (index: number) => {
        const box = boxes[index];
        const overlap = Math.max(0, Math.min(vBox.right, box.right) - Math.max(vBox.left, box.left)) *
          Math.max(0, Math.min(vBox.bottom, box.bottom) - Math.max(vBox.top, box.top));
        const centerDist = Math.hypot(vBox.cx - box.cx, vBox.cy - box.cy) /
          Math.max(0.1, Math.sqrt(vBox.area) + Math.sqrt(box.area));
        const victim = stack[vIdx], host = stack[index];
        const alignment = Math.abs(Math.cos((victim.deg - host.deg) * Math.PI / 180));
        return overlap / Math.max(0.01, Math.min(vBox.area, box.area)) -
          centerDist + 0.2 * alignment + (victim.m === host.m ? 0.2 : 0);
      };
      const affinities = new Map(neighborPairs.map(n => [n.idx, affinity(n.idx)]));
      neighborPairs.sort((a, b) => a.dist - b.dist ||
        (affinities.get(b.idx) ?? 0) - (affinities.get(a.idx) ?? 0) || boxes[b.idx].area - boxes[a.idx].area);
    } else {
      neighborPairs.sort((a, b) => a.dist - b.dist || boxes[b.idx].area - boxes[a.idx].area);
    }

    let cand: Pose[] | null = null;
    let mutableSet: Set<number> | null = null;

    if (trial % 4 === 3 && stack.length > 6 && neighborPairs.length >= 2 && neighborPairs[0].dist <= 0.25) {
      // Strategy C: Drop 2 adjacent layers + WASM refit of 2..3 surrounding neighbors (-2 layers in one shot).
      const dropSet = new Set<number>([vIdx, neighborPairs[0].idx]);
      const chosenNeighbors = neighborPairs.slice(1, 4).map((n) => n.idx);
      const chosenSet = new Set(chosenNeighbors);
      const nextStack: Pose[] = [];
      const nextMut = new Set<number>();
      for (let i = 0; i < stack.length; i++) {
        if (dropSet.has(i)) continue;
        if (chosenSet.has(i)) nextMut.add(nextStack.length);
        nextStack.push(stack[i]);
      }
      if (nextStack.length > 0 && nextStack.length < stack.length && nextMut.size > 0) {
        cand = nextStack;
        mutableSet = nextMut;
      }
    } else if (trial % 3 !== 2) {
      // Strategy A: Drop 1 victim + continuous WASM refit of 1..3 nearest neighbors.
      const chosenNeighbors = neighborPairs.filter((n) => n.dist <= 0.45).slice(0, 3).map((n) => n.idx);
      const nextStack: Pose[] = [];
      const nextMut = new Set<number>();
      const chosenSet = new Set(chosenNeighbors);
      for (let i = 0; i < stack.length; i++) {
        if (i === vIdx) continue;
        if (chosenSet.has(i)) nextMut.add(nextStack.length);
        nextStack.push(stack[i]);
      }
      if (nextStack.length > 0 && nextStack.length < stack.length && nextMut.size > 0) {
        cand = nextStack;
        mutableSet = nextMut;
      }
    } else {
      // Strategy B: True 2-for-1 (or 3-for-1) material-upgrade + continuous WASM refit.
      const closeNeighbors = neighborPairs.filter((n) => n.dist <= 0.25);
      if (closeNeighbors.length >= 1) {
        const dropCount = trial % 6 === 5 && closeNeighbors.length >= 2 && stack.length > 4 ? 2 : 1;
        const nIndices = closeNeighbors.slice(0, dropCount).map((n) => n.idx);
        const dropSet = new Set<number>([vIdx, ...nIndices]);
        const primary = stack[nIndices[0]];

        let left = vBox.left, right = vBox.right, top = vBox.top, bottom = vBox.bottom;
        for (const ni of nIndices) {
          left = Math.min(left, boxes[ni].left);
          right = Math.max(right, boxes[ni].right);
          top = Math.min(top, boxes[ni].top);
          bottom = Math.max(bottom, boxes[ni].bottom);
        }
        const uw = Math.max(0.1, right - left);
        const uh = Math.max(0.1, bottom - top);
        const ux = (left + right) * 0.5;
        const uy = (top + bottom) * 0.5;
        const unionSpan = Math.hypot(uw, uh);

        let mat = primary.m;
        if (trial % 6 === 2 && unionSpan >= 6 && longRims.length) {
          mat = longRims[0].m;
        } else if (trial % 9 === 8 && compactRims.length) {
          mat = compactRims[0].m;
        }
        const rad = (primary.deg * Math.PI) / 180;
        const alongX = uw >= uh;
        const longSpan = Math.max(uw, uh);
        const shortSpan = Math.min(uw, uh);
        const baseDimLong = alongX ? mat.width : mat.height;
        const baseDimShort = alongX ? mat.height : mat.width;
        let sx = Math.max(floorScale, (alongX ? longSpan : shortSpan) / Math.max(1, baseDimLong));
        let sy = Math.max(floorScale, (alongX ? shortSpan : longSpan) / Math.max(1, baseDimShort));
        if (sx > sy * 4.9) sx = sy * 4.9;
        if (sy > sx * 4.9) sy = sx * 4.9;
        const spriteCenter = { x: mat.originX + mat.width / 2, y: mat.originY + mat.height / 2 };
        let repl = place(mat, { x: ux, y: uy }, sx, sy, rad, spriteCenter);
        if (!contained(repl, shape)) {
          repl = place(mat, { x: ux, y: uy }, Math.max(floorScale, sx * 0.85), Math.max(floorScale, sy * 0.85), rad, spriteCenter);
        }
        if (contained(repl, shape)) {
          const insertAt = Math.min(...dropSet);
          const nextStack: Pose[] = [];
          const nextMut = new Set<number>();
          let insertedIdx = -1;
          const extraNeighbor = neighborPairs.find((n) => !dropSet.has(n.idx))?.idx;
          for (let i = 0; i < stack.length; i++) {
            if (i === insertAt) {
              insertedIdx = nextStack.length;
              nextStack.push(repl);
            }
            if (dropSet.has(i)) continue;
            if (i === extraNeighbor) nextMut.add(nextStack.length);
            nextStack.push(stack[i]);
          }
          if (insertedIdx >= 0 && nextStack.length < stack.length) {
            nextMut.add(insertedIdx);
            cand = nextStack;
            mutableSet = nextMut;
          }
        }
      }
    }

    if (!cand || !mutableSet || cand.length >= stack.length) continue;

    // Preserve the cheap, already valid removal before spending on refits.
    const direct = await verifyTrial(cand);
    if (direct) return direct;
    if (shouldAbort?.()) return null;
    const opted = await optimizeSubsetLayers(cand, mutableSet, fineShape, shape, threshold, minScale, 110, 1);
    if (opted.every((pose, index) => pose === cand[index])) continue;
    const checked = await verifyTrial(opted, true);
    if (checked) return checked;
  }

  // Fallback for very small stacks (e.g. synthetic unit tests).
  if (stack.length <= 14) {
    try {
      const target = Math.max(1, stack.length - 2);
      const repacked = filterValidPoses(
        await repack(stack, target, fineShape, threshold, makeYieldTick(shouldAbort), async () => undefined, 85, minScale),
        shape,
        minScale
      );
      if (repacked.length > 0 && repacked.length < stack.length) {
        const checked = await verifyTrial(repacked);
        if (checked) return checked;
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Heal small leaks and rim gaps on the lightweight fineShape grid within a strict layer budget.
 */
function healOnFineGrid(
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
      const arcCands = planArcStrips(shape, pool, fineShape.grid, ev.cells, false, threshold, floorScale, Math.min(3, rem), round + seedOffset, stack, 0);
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
        const cand = propose(stack, shape, pool, gap, round + seedOffset, stack.length + 1, false, threshold, floorScale);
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

export interface CleanResynthesisParams {
  best: Checked;
  fineShape: Shape;
  shape: Shape;
  pool: Material[];
  verifier: VerifierLike;
  white: boolean;
  threshold: number;
  minScale: number;
  maxLeakRatio: number;
  compactFloor: { cells?: number; ratio?: number };
  round: number;
  shouldAbort?: () => boolean;
  maxMs?: number;
}

function selectDiverseMaterials(pool: Material[], white: boolean, threshold: number): Material[] {
  const seen = new Set<string>();
  const picked: Material[] = [];
  const push = (m: Material | undefined) => {
    if (!m || seen.has(m.part.code)) return;
    seen.add(m.part.code);
    picked.push(m);
  };
  const byPurity = pool.slice().sort((a, b) => {
    const pa = a.blackArea / Math.max(1, a.blackArea + a.colorArea);
    const pb = b.blackArea / Math.max(1, b.blackArea + b.colorArea);
    return pb - pa || b.blackArea - a.blackArea;
  });
  push(byPurity[0]);
  push(byPurity[1]);
  push(findRims(pool, white, threshold)[0]?.m);
  push(findLongRims(pool, white, threshold)[0]?.m);
  push(findCurvedMaterials(pool, white, threshold)[0]?.m);
  for (const m of byPurity) {
    if (picked.length >= 6) break;
    push(m);
  }
  return picked;
}

/**
 * Background Clean Re-synthesis:
 * builds a fresh minimal-layer layout from scratch using Dump-anchored large interior bases,
 * curved-arc & long-rim closure, WASM continuous optimization, and bounded 8x precision heal.
 * Returns a result ONLY if it strictly beats best.stack.length with >= floor coverage and 0 spill.
 */
export async function runCleanResynthesis(params: CleanResynthesisParams): Promise<Checked | null> {
  const {
    best,
    fineShape,
    shape,
    pool,
    verifier,
    white,
    threshold,
    minScale,
    maxLeakRatio,
    compactFloor,
    round,
    shouldAbort,
    maxMs = 12_000
  } = params;

  if (white || !pool.length || best.stack.length <= 12 || shouldAbort?.()) return null;

  const t0 = performance.now();
  const maxLayers = best.stack.length - 1;
  const targetFloorRatio = compactFloor.ratio ?? best.result.coveredRatio;
  const yieldTick = makeYieldTick(() => !!shouldAbort?.() || performance.now() - t0 > maxMs);
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);

  // Phase 1: Dump-anchored & high-purity large interior bases.
  const diverse = selectDiverseMaterials(pool, white, threshold);
  const candidates: Pose[] = [];
  const seedOffset = round * 0.43;
  for (const m of diverse) {
    const bases = closingBases(fineShape, m, seedOffset).slice(0, 12);
    for (const p of bases) {
      if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) >= floorScale && contained(p, shape)) {
        candidates.push(p);
      }
    }
  }
  if (!candidates.length) return null;

  // Greedily pick up to min(24, floor(maxLayers * 0.4)) high-gain bases on fineShape.grid.
  const baseCap = Math.max(4, Math.min(24, Math.floor(maxLayers * 0.4)));
  const baseStack: Pose[] = [];
  let curEv = evalOnGrid(baseStack, fineShape, threshold);

  // Pick initial largest-gain base whose core is near a dump focus when available.
  const usedIdx = new Set<number>();
  for (let step = 0; step < baseCap; step++) {
    if (shouldAbort?.() || performance.now() - t0 > maxMs * 0.45) break;
    if (curEv.ratio >= 0.94 && curEv.leaks === 0) break;
    let bestIdx = -1;
    let bestGain = -Infinity;
    const sampleStride = candidates.length > 36 ? 2 : 1;
    for (let ci = step % sampleStride; ci < candidates.length; ci += sampleStride) {
      if (usedIdx.has(ci)) continue;
      const p = candidates[ci];
      const trial = [p, ...baseStack];
      const ev = evalOnGrid(trial, fineShape, threshold);
      if (ev.spill > 0) continue;
      const leakDelta = ev.leaks - curEv.leaks;
      const covGain = ev.covered - curEv.covered;
      const score = covGain - Math.max(0, leakDelta) * 1.5;
      if (score > bestGain && (covGain > 8 || (leakDelta < 0 && covGain >= -4))) {
        bestGain = score;
        bestIdx = ci;
      }
    }
    if (bestIdx < 0) break;
    usedIdx.add(bestIdx);
    baseStack.unshift(candidates[bestIdx]);
    curEv = evalOnGrid(baseStack, fineShape, threshold);
  }
  if (!baseStack.length) return null;

  let stack = baseStack;
  try {
    stack = await optimizeLayout(stack, fineShape, threshold, yieldTick, async () => undefined, 3, 85, minScale);
  } catch {
    return null;
  }
  stack = filterValidPoses(stack, shape, minScale);
  if (!stack.length) return null;

  // Phase 2: Clean curved-arc + long-rim closure on fineShape.grid.
  const phase2Budget = Math.max(1, maxLayers - stack.length);
  stack = healOnFineGrid(stack, fineShape, shape, pool, threshold, minScale, phase2Budget, 0.992, maxLeakRatio, round * 11);
  if (shouldAbort?.() || performance.now() - t0 > maxMs * 0.8) return null;

  // If still near the layer cap, try a quick repack to shed newly-redundant base layers.
  if (stack.length > Math.floor(maxLayers * 0.85)) {
    try {
      const target = Math.max(8, Math.floor(stack.length * 0.82));
      const trimmed = await repack(stack, target, fineShape, threshold, yieldTick, async () => undefined, 85, minScale);
      if (trimmed.length > 0 && trimmed.length < stack.length) {
        stack = filterValidPoses(trimmed, shape, minScale);
      }
    } catch {
      // Ignore repack abort and proceed to 8x check with current stack.
    }
  }
  if (!stack.length || stack.length >= best.stack.length) return null;

  // Phase 3: Full 8x check + bounded precision heal strictly below best.stack.length.
  const seedChecked = await verifier.checkSeed(stack);
  if (typeof seedChecked === 'string') return null;

  let cur: Checked = seedChecked;
  if (improves(cur.result, best.result, 1, true, maxLeakRatio, 0, compactFloor.ratio)) {
    return cur;
  }

  let curCells = verifier.mask(cur);
  const finishFor = rimFinisher(shape, pool, verifier.grid, false, threshold, 0, minScale, 0);
  const plan = edgePlanner(shape, pool, verifier.grid, false, threshold, minScale, 0);
  let healRound = 0;

  while (cur.stack.length < maxLayers && cur.result.coveredRatio < targetFloorRatio) {
    if (shouldAbort?.() || performance.now() - t0 > maxMs) break;
    const room = maxLayers - cur.stack.length;
    if (room <= 0) break;

    let cand: Pose[] | null = null;
    if (healRound % 3 === 0) {
      const arcs = planArcStrips(shape, pool, verifier.grid, curCells, false, threshold, minScale, Math.min(4, room), healRound, cur.stack, 0);
      if (arcs.length) cand = [...arcs, ...cur.stack];
    } else if (healRound % 3 === 1) {
      const bands = plan(curCells, healRound, Math.min(6, room), cur.stack);
      if (bands.length) cand = [...bands, ...cur.stack];
    } else {
      cand = finishFor.next(cur.stack, curCells, maxLayers);
    }
    healRound++;
    if (!cand?.length || cand.length > maxLayers) continue;

    const next = await verifier.check(cand, cur, false);
    if (typeof next !== 'string' && next.result.spillSamples === 0 && next.result.coveredRatio > cur.result.coveredRatio) {
      cur = next;
      curCells = verifier.mask(cur);
      if (improves(cur.result, best.result, 1, true, maxLeakRatio, 0, compactFloor.ratio)) {
        return cur;
      }
    }
  }

  return improves(cur.result, best.result, 1, true, maxLeakRatio, 0, compactFloor.ratio) ? cur : null;
}
