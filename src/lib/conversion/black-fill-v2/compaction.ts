import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { findCurvedMaterials, findPolygonArcs } from './arcBands';
import { contained, place, toWorld } from './compositor';
import { findLongRims, findRims, poseKey } from './edgeBands';
import type { Checked, RedundancyReport } from './precision';
import type { Material, Pose, Shape } from './types';

function zeroUniqueIndices(report: RedundancyReport, count: number): number[] {
  const indices: number[] = [];
  for (let i = 0; i < count; i++) {
    if (report.soleSolid[i] === 0 && report.soleMask[i] === 0) indices.push(i);
  }
  return indices;
}

/** Reclaim a layer slot during coverage search without switching to compact
 * mode. The 2× redundancy report proposes bounded removals; the caller
 * must verify them losslessly on the normal 8× acceptance grid. */
export function createCoveragePruner(rank: (checked: Checked) => RedundancyReport, batchSize = 1) {
  let ranked: Checked | undefined;
  let candidates: number[] = [];
  return (current: Checked): Pose[] | null => {
    if (current.stack.length <= 1) return null;
    if (ranked !== current) {
      ranked = current;
      const report = rank(current);
      // Try the topmost zero-ranked layers first, at most eight per result.
      candidates = zeroUniqueIndices(report, current.stack.length).slice(-8);
    }
    if (batchSize === 1) {
      const index = candidates.pop();
      return index === undefined ? null : current.stack.filter((_, i) => i !== index);
    }
    if (candidates.length < 2) return null;
    const removed = new Set(candidates.splice(-batchSize));
    return current.stack.filter((_, i) => !removed.has(i));
  };
}

function longestRankedRun(count: number, eligible: (index: number) => boolean) {
  let start = 0, length = 0, bestStart = 0, bestLength = 0;
  for (let i = 0; i < count; i++) {
    if (eligible(i)) {
      if (!length) start = i;
      if (++length > bestLength) { bestLength = length; bestStart = start; }
    } else length = 0;
  }
  return { start: bestStart, length: bestLength };
}

/** A long consecutive zero-ranked run is a better batch candidate than
 * unrelated zero-ranked tail layers. Exact pixel and artifact checks remain
 * the caller's responsibility. */
export function pruneZeroCoverageRun(current: Checked, report: RedundancyReport, batchSize: 3 | 8 | 10 = 3): Pose[] | null {
  const run = longestRankedRun(current.stack.length, i => report.soleSolid[i] === 0 && report.soleMask[i] === 0);
  if (run.length < (batchSize === 3 ? 6 : 12)) return null;
  const end = run.start + run.length;
  return current.stack.filter((_, i) => i < end - batchSize || i >= end);
}

/** Refine a small coarse-zero group on its affected exact tiles before
 * proposing a larger deletion batch. The caller still locks every exact
 * covered pixel and all existing artifact checks. */
export function createFineCoveragePruner(
  rank: (checked: Checked) => RedundancyReport,
  rankCandidates: (checked: Checked, indices: readonly number[]) => RedundancyReport | null
) {
  let attempted: Checked | undefined;
  return (current: Checked): Pose[] | null => {
    if (attempted === current) return null;
    attempted = current;
    const coarse = rank(current);
    const indices = zeroUniqueIndices(coarse, current.stack.length);
    if (indices.length <= 4 || indices.length > 16) return null;
    const fine = rankCandidates(current, indices);
    if (fine?.gridScale !== 8) return null;
    const zero = indices.filter(index => fine.soleSolid[index] === 0 && fine.soleMask[index] === 0);
    if (zero.length <= 4) return null;
    const remove = new Set(zero.slice(-8));
    return current.stack.filter((_, index) => !remove.has(index));
  };
}

/** Consecutive low-unique Royal white layers often sit below the same
 * clean sink. Propose a single small batch, not repeated full rasters for
 * each layer. Positive 2× counts are only a hint; the exact caller must
 * preserve every previously covered pixel and reject new colour defects. */
export function createWeakWhitePruner(rank: (checked: Checked) => RedundancyReport) {
  let attempted: Checked | undefined;
  return (current: Checked): Pose[] | null => {
    if (attempted === current || current.stack.length < 32) return null;
    attempted = current;
    const report = rank(current);
    const run = longestRankedRun(current.stack.length, i =>
      report.soleSolid[i] > 0 && report.soleSolid[i] <= 4 && report.soleMask[i] <= 4);
    if (run.length < 2) return null;
    const end = run.start + Math.min(8, run.length);
    return current.stack.filter((_, i) => i < run.start || i >= end);
  };
}

/** Explore a large edge patch at a full layer budget by privately trading
 * one or two low-unique-coverage layers for it. Never submit an over-cap
 * intermediate stack. Only the 8× verifier can accept the trade. */
export function createCoverageBandReplacement(
  rank: (checked: Checked) => RedundancyReport,
  plan: (stack: Pose[], cells: Uint8Array, seed: number, cap: number) => Pose[] | null
) {
  let ranked: Checked | undefined;
  let weak: number[] = [];
  let pending: Pose[][] = [];
  let round = 0;
  const seen = new Set<string>();
  return (current: Checked, cells: Uint8Array): Pose[] | null => {
    const stack = current.stack;
    if (ranked !== current) {
      ranked = current;
      const report = rank(current);
      weak = stack.map((_, i) => i)
        .filter(i => report.soleMask[i] === 0)
        .sort((a, b) => report.soleSolid[a] - report.soleSolid[b] || a - b)
        .slice(0, 3);
      pending = [];
      seen.clear();
    }
    if (!weak.length) return null;
    if (pending.length) return pending.shift() ?? null;
    const expanded = plan(stack, cells, round++, stack.length + 1);
    if (!expanded || expanded.length !== stack.length + 1 ||
      !stack.every((p, i) => expanded[i + 1] === p)) return null;
    const patch = expanded[0];
    const key = poseKey(patch);
    if (seen.has(key)) return null;
    seen.add(key);
    if (seen.size > 64) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    // Prefer a two-to-one trial, then try the best single-layer trades
    // against the same immutable verified layout.
    if (weak.length > 1) {
      pending.push([patch, ...stack.filter((_, i) => i !== weak[0] && i !== weak[1])]);
    }
    for (const index of weak) pending.push([patch, ...stack.filter((_, i) => i !== index)]);
    return pending.shift() ?? null;
  };
}

type Stage = 'trim_dupes' | 'ranked_prune' | 'rebuild_rim' | 'coalesce' | 'absorb' | 'idle';

export interface RebuildContext {
  pool: Material[];
  white: boolean;
  threshold: number;
}

export interface CompactDropBudget {
  allowDrop: boolean;
  remainingCells4x: number;
  /** Optional silhouette guard capping single-layer loss in 2x cells. */
  maxSingleLayerDrop2x?: number;
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
  cx: number;
  cy: number;
  area: number;
}

interface DupeTask {
  key: string;
  dropCount: number;
  maxTriedFail: number;
  minTriedOk: number;
}

function poseBounds(p: Pose): Box {
  const m = p.m;
  const c = toWorld(p, { x: m.originX + m.width / 2, y: m.originY + m.height / 2 });
  const w = (m.width + 1) * Math.abs(p.sx) / 2;
  const h = (m.height + 1) * Math.abs(p.sy) / 2;
  const rx = Math.abs(p.cos) * w + Math.abs(p.sin) * h;
  const ry = Math.abs(p.sin) * w + Math.abs(p.cos) * h;
  return {
    left: c.x - rx,
    right: c.x + rx,
    top: c.y - ry,
    bottom: c.y + ry,
    cx: c.x,
    cy: c.y,
    area: rx * ry * 4
  };
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function boxDistance(a: Box, b: Box): number {
  const dx = Math.max(0, a.left - b.right, b.left - a.right);
  const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
  return Math.hypot(dx, dy);
}

function packDisjointBatches(candidates: readonly Pose[], maxBatch = 48): Pose[][] {
  const batches: Pose[][] = [];
  const batchBoxes: Box[][] = [];
  for (const p of candidates) {
    const b = poseBounds(p);
    let placed = false;
    for (let bi = 0; bi < batches.length; bi++) {
      if (batches[bi].length >= maxBatch) continue;
      const existing = batchBoxes[bi];
      let overlaps = false;
      for (let j = 0; j < existing.length; j++) {
        if (boxesOverlap(b, existing[j])) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        batches[bi].push(p);
        batchBoxes[bi].push(b);
        placed = true;
        break;
      }
    }
    if (!placed) {
      batches.push([p]);
      batchBoxes.push([b]);
    }
  }
  return batches.reverse();
}

function buildFallbackChunks(stack: readonly Pose[], minScale: number): Pose[][] {
  const belowMin: Pose[] = [];
  const tier0: Pose[] = [];
  const tier1: Pose[] = [];
  const tier2: Pose[] = [];
  for (const p of stack) {
    const s = Math.min(Math.abs(p.sx), Math.abs(p.sy));
    if (s < minScale) belowMin.push(p);
    else if (s <= 0.002) tier0.push(p);
    else if (s <= 0.01) tier1.push(p);
    else tier2.push(p);
  }
  const chunks: Pose[][] = [];
  const pushTier = (list: Pose[], size: number) => {
    for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  };
  pushTier(tier2, 32);
  pushTier(tier1, 48);
  pushTier(tier0, 48);
  pushTier(belowMin, 48);
  return chunks;
}

function mergePolygonSides(shape: Shape) {
  const poly = shape.polygon;
  const list: { a: { x: number; y: number }; angle: number; len: number }[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const prev = list[list.length - 1];
    if (prev && Math.cos(prev.angle - angle) > 1 - 1e-10) prev.len += len;
    else if (len > 0) list.push({ a, angle, len });
  }
  if (list.length >= 2) {
    const first = list[0];
    const last = list[list.length - 1];
    if (Math.cos(last.angle - first.angle) > 1 - 1e-10) {
      first.a = last.a;
      first.len += last.len;
      list.pop();
    }
  }
  return list;
}

function collectDupeGroups(stack: readonly Pose[]): { key: string; count: number }[] {
  const counts = new Map<string, number>();
  for (let i = 0; i < stack.length; i++) {
    const k = poseKey(stack[i]);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const list: { key: string; count: number }[] = [];
  for (const [key, count] of counts) {
    if (count >= 2) list.push({ key, count });
  }
  list.sort((a, b) => b.count - a.count);
  return list;
}

interface RebuildEntry {
  key: string;
  trial: Pose[];
}

function findParallelStaircaseVictims(
  stack: readonly Pose[],
  edge: { a: { x: number; y: number }; angle: number; len: number },
  floorScale: number
): { idx: number; along: number }[] {
  const cos = Math.cos(edge.angle);
  const sin = Math.sin(edge.angle);
  const maxThick = Math.max(0.18, floorScale * 3.6);
  const victims: { idx: number; along: number }[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > maxThick) continue;
    const alongSelfX = Math.abs(p.sx) * p.m.width >= Math.abs(p.sy) * p.m.height;
    const poseAngle = (p.deg * Math.PI) / 180 + (alongSelfX ? 0 : Math.PI / 2);
    if (Math.abs(Math.cos(poseAngle - edge.angle)) <= 0.90) continue;
    const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
    const along = (c.x - edge.a.x) * cos + (c.y - edge.a.y) * sin;
    const dist = (c.y - edge.a.y) * cos - (c.x - edge.a.x) * sin;
    if (along >= -0.15 && along <= edge.len + 0.15 && dist >= -0.05 && dist <= 1.05) {
      victims.push({ idx: i, along });
    }
  }
  return victims;
}

function hasStaircaseSide(stack: readonly Pose[], shape: Shape | undefined, minScale: number): boolean {
  if (!shape) return false;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const sides = mergePolygonSides(shape);
  for (let si = 0; si < sides.length; si++) {
    if (findParallelStaircaseVictims(stack, sides[si], floorScale).length >= 4) return true;
  }
  return false;
}

/**
 * Build whole-side staircase collapse trials (Part 0: replacing parallel 3..20 layer rim staircases
 * with 1-tier or self-masking 2-tier elongated strips, plus middle-only collapse preserving corners),
 * fine rim strip replacements (Part A), and collinear small-square chain replacements (Part B).
 */
function buildRebuildTrials(
  stack: readonly Pose[],
  shape: Shape,
  minScale: number,
  rebuildCtx: RebuildContext,
  soleSolidOf: (p: Pose) => number,
  soleMaskOf: (p: Pose) => number,
  triedKeys: ReadonlySet<string>
): RebuildEntry[] {
  const compactRims = findRims(rebuildCtx.pool, rebuildCtx.white, rebuildCtx.threshold);
  const longRims = findLongRims(rebuildCtx.pool, rebuildCtx.white, rebuildCtx.threshold);
  const rims = compactRims;
  if (!rims.length && !longRims.length) return [];
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const sides = mergePolygonSides(shape);
  const trials: RebuildEntry[] = [];
  const maxTrials = 128;

  const pushTrial = (key: string, trial: Pose[]) => {
    if (triedKeys.has(key) || trial.length >= stack.length || trials.length >= maxTrials) return;
    trials.push({ key, trial });
  };

  // Part 0: Whole-side staircase collapse across top 2 rim materials.
  const makeTier = (
    candRim: typeof rims[number],
    edge: { a: { x: number; y: number }; angle: number; len: number },
    thin: number,
    segStart = 0,
    segEnd = edge.len
  ): Pose[] => {
    const segLen = segEnd - segStart;
    if (segLen <= 0.05) return [];
    const cos = Math.cos(edge.angle);
    const sin = Math.sin(edge.angle);
    const rAlongX = Math.abs(Math.cos(candRim.angle)) > Math.abs(Math.sin(candRim.angle));
    const wide = Math.min(thin * 4.9, Math.max(thin, (segLen * 0.96) / Math.max(1, candRim.length)));
    const sx = rAlongX ? wide : thin;
    const sy = rAlongX ? thin : wide;
    const localAngle = Math.atan2(sy * Math.sin(candRim.angle), sx * Math.cos(candRim.angle));
    const span = candRim.length * Math.hypot(sx * Math.cos(candRim.angle), sy * Math.sin(candRim.angle));
    const count = Math.max(1, Math.ceil(segLen / (span * 0.90)));
    const out: Pose[] = [];
    for (let j = 0; j < count; j++) {
      const rawAlong = segStart + ((j + 0.5) / count) * segLen;
      const along = Math.min(Math.max(span * 0.505, rawAlong), edge.len - span * 0.505);
      const pos = { x: edge.a.x + cos * along - sin * 0.0008, y: edge.a.y + sin * along + cos * 0.0008 };
      const p = place(candRim.m, pos, sx, sy, edge.angle - localAngle, candRim.pivot);
      if (contained(p, shape)) out.push(p);
    }
    return out;
  };

  // Part 0: Whole-side staircase collapse across top compact & long rim materials.
  const sideRims: typeof rims = [];
  if (longRims.length) sideRims.push(longRims[0]);
  for (let ri = 0; ri < Math.min(2, rims.length); ri++) {
    if (!sideRims.some((r) => r.m === rims[ri].m)) sideRims.push(rims[ri]);
  }
  for (let ri = 0; ri < sideRims.length && trials.length < maxTrials; ri++) {
    const candRim = sideRims[ri];
    for (let si = 0; si < sides.length && trials.length < maxTrials; si++) {
      const edge = sides[si];
      if (edge.len < 9 && candRim !== rims[0] && candRim.length > 48) continue;
      const victims = findParallelStaircaseVictims(stack, edge, floorScale);
      if (victims.length < 3) continue;
      const dropAll = new Set<number>(victims.map((v) => v.idx));
      const insertAllAt = Math.min(...dropAll);
      const medThin = Math.max(floorScale * 1.55, 0.078);
      const tightThin = Math.max(floorScale * 1.3, 0.065);
      const innerThin = Math.max(floorScale * 2.35, 0.118);

      const schemes: { name: string; strips: Pose[]; drop: Set<number>; insertAt: number }[] = [
        { name: `s${si}:r${ri}:1med`, strips: makeTier(candRim, edge, medThin), drop: dropAll, insertAt: insertAllAt },
        { name: `s${si}:r${ri}:1tight`, strips: makeTier(candRim, edge, tightThin), drop: dropAll, insertAt: insertAllAt },
        { name: `s${si}:r${ri}:2tier`, strips: [...makeTier(candRim, edge, floorScale), ...makeTier(candRim, edge, innerThin)], drop: dropAll, insertAt: insertAllAt }
      ];

      // Middle-only collapse (keep the 2 victims closest to the two vertices/corners).
      if (victims.length >= 5) {
        const sortedByAlong = victims.slice().sort((a, b) => a.along - b.along);
        const midVictims = sortedByAlong.slice(1, sortedByAlong.length - 1);
        const midStart = Math.max(0, midVictims[0].along - 0.35);
        const midEnd = Math.min(edge.len, midVictims[midVictims.length - 1].along + 0.35);
        const dropMid = new Set<number>(midVictims.map((v) => v.idx));
        const insertMidAt = Math.min(...dropMid);
        schemes.push({
          name: `s${si}:r${ri}:mid1`,
          strips: makeTier(candRim, edge, medThin, midStart, midEnd),
          drop: dropMid,
          insertAt: insertMidAt
        });
        schemes.push({
          name: `s${si}:r${ri}:mid2`,
          strips: [...makeTier(candRim, edge, floorScale, midStart, midEnd), ...makeTier(candRim, edge, innerThin, midStart, midEnd)],
          drop: dropMid,
          insertAt: insertMidAt
        });
      }

      for (const sc of schemes) {
        if (!sc.strips.length || sc.strips.length >= sc.drop.size) continue;
        const out: Pose[] = [];
        for (let i = 0; i < stack.length; i++) {
          if (i === sc.insertAt) out.push(...sc.strips);
          if (!sc.drop.has(i)) out.push(stack[i]);
        }
        pushTrial(sc.name, out);
      }
    }
  }

  // Part C: Material-agnostic & angle-agnostic spatial confetti-cluster replacement.
  // Finds dense 3x3 piles (>=4 tiny layers <= 0.09) regardless of material/rotation
  // and proposes 1-2 clean elongated high-purity strips aligned to the nearest edge.
  if (trials.length < maxTrials && rims.length > 0) {
    const smallCapC = Math.max(0.09, floorScale * 1.8);
    const smallItems: { idx: number; cx: number; cy: number }[] = [];
    for (let i = 0; i < stack.length; i++) {
      const p = stack[i];
      if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) <= smallCapC) {
        const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
        smallItems.push({ idx: i, cx: c.x, cy: c.y });
      }
    }
    const buckets = new Map<string, { idx: number; cx: number; cy: number }[]>();
    for (let si = 0; si < smallItems.length; si++) {
      const item = smallItems[si];
      const k0 = `a:${Math.floor(item.cx / 3)},${Math.floor(item.cy / 3)}`;
      const k1 = `b:${Math.floor((item.cx + 1.5) / 3)},${Math.floor((item.cy + 1.5) / 3)}`;
      let b0 = buckets.get(k0); if (!b0) { b0 = []; buckets.set(k0, b0); } b0.push(item);
      let b1 = buckets.get(k1); if (!b1) { b1 = []; buckets.set(k1, b1); } b1.push(item);
    }
    const seenClusterSig = new Set<string>();
    const clusters = [...buckets.entries()]
      .filter(([, list]) => list.length >= 4)
      .sort((a, b) => b[1].length - a[1].length);

    const scalePairs: [number, number][] = [[0.24, 0.12], [0.20, 0.10], [0.16, 0.08], [0.12, 0.06]];
    let processedClusters = 0;
    for (const [bKey, cluster] of clusters) {
      if (processedClusters >= 10 || trials.length >= maxTrials) break;
      const sig = cluster.map((x) => x.idx).sort((a, b) => a - b).join(',');
      if (seenClusterSig.has(sig)) continue;
      seenClusterSig.add(sig);
      processedClusters++;

      const cx = cluster.reduce((sum, x) => sum + x.cx, 0) / cluster.length;
      const cy = cluster.reduce((sum, x) => sum + x.cy, 0) / cluster.length;
      let bestEdge = sides[0];
      let minDist = Infinity;
      for (let ei = 0; ei < sides.length; ei++) {
        const e = sides[ei];
        const ec = Math.cos(e.angle), es = Math.sin(e.angle);
        const al = Math.max(0, Math.min(e.len, (cx - e.a.x) * ec + (cy - e.a.y) * es));
        const d = Math.hypot(cx - (e.a.x + ec * al), cy - (e.a.y + es * al));
        if (d < minDist) { minDist = d; bestEdge = e; }
      }
      const dropAll = new Set<number>(cluster.map((x) => x.idx));
      const insertLo = Math.min(...dropAll);
      const insertHi = Math.max(...dropAll);

      for (let ri = 0; ri < Math.min(2, rims.length) && trials.length < maxTrials; ri++) {
        const candRim = rims[ri];
        const rAlongX = Math.abs(Math.cos(candRim.angle)) > Math.abs(Math.sin(candRim.angle));
        const pivot = { x: candRim.m.originX + candRim.m.width / 2, y: candRim.m.originY + candRim.m.height / 2 };
        let repl: Pose[] | null = null;
        for (const [lenS, thinS] of scalePairs) {
          const sx = rAlongX ? Math.max(floorScale, lenS) : Math.max(floorScale, thinS);
          const sy = rAlongX ? Math.max(floorScale, thinS) : Math.max(floorScale, lenS);
          for (const flip of [0, Math.PI]) {
            const p = place(candRim.m, { x: cx, y: cy }, sx, sy, bestEdge.angle + flip, pivot);
            if (contained(p, shape)) { repl = [p]; break; }
          }
          if (repl) break;
        }
        if (!repl) {
          // Fallback: align along bestEdge near centroid using outer lip
          const ec = Math.cos(bestEdge.angle), es = Math.sin(bestEdge.angle);
          const midAl = Math.max(0.5, Math.min(bestEdge.len - 0.5, (cx - bestEdge.a.x) * ec + (cy - bestEdge.a.y) * es));
          const sx = rAlongX ? Math.max(floorScale, 0.24) : Math.max(floorScale, 0.06);
          const sy = rAlongX ? Math.max(floorScale, 0.06) : Math.max(floorScale, 0.24);
          const la = Math.atan2(sy * Math.sin(candRim.angle), sx * Math.cos(candRim.angle));
          const pos = { x: bestEdge.a.x + ec * midAl - es * 0.001, y: bestEdge.a.y + es * midAl + ec * 0.001 };
          const p = place(candRim.m, pos, sx, sy, bestEdge.angle - la, candRim.pivot);
          if (contained(p, shape)) repl = [p];
        }
        if (!repl || repl.length >= cluster.length) continue;

        // Variant 1a: replace all at bottom of cluster z-range
        const outLo: Pose[] = [];
        for (let i = 0; i < stack.length; i++) {
          if (i === insertLo) outLo.push(...repl);
          if (!dropAll.has(i)) outLo.push(stack[i]);
        }
        pushTrial(`pC:${bKey}:r${ri}:lo`, outLo);

        // Variant 1b: replace all at top of cluster z-range (hides lower colored bellies)
        if (insertHi !== insertLo) {
          const outHi: Pose[] = [];
          for (let i = 0; i < stack.length; i++) {
            if (!dropAll.has(i)) outHi.push(stack[i]);
            if (i === insertHi) outHi.push(...repl);
          }
          pushTrial(`pC:${bKey}:r${ri}:hi`, outHi);
        }

        // Variant 2: conservative 75% lowest-soleSolid subset replacement
        if (cluster.length >= 6) {
          const sorted = cluster.slice().sort((a, b) => soleSolidOf(stack[a.idx]) - soleSolidOf(stack[b.idx]));
          const dropSub = new Set<number>(sorted.slice(0, Math.floor(cluster.length * 0.75)).map((x) => x.idx));
          if (dropSub.size > repl.length) {
            const subIns = Math.min(...dropSub);
            const outSub: Pose[] = [];
            for (let i = 0; i < stack.length; i++) {
              if (i === subIns) outSub.push(...repl);
              if (!dropSub.has(i)) outSub.push(stack[i]);
            }
            pushTrial(`pC:${bKey}:r${ri}:sub`, outSub);
          }
        }
      }
    }
  }

  // Part A: safe per-side long-strip replacement across top 3 rim materials at two thicknesses.
  const thinCandidates = [floorScale, Math.min(0.10, floorScale * 1.6)];
  for (let ri = 0; ri < Math.min(3, rims.length) && trials.length < maxTrials; ri++) {
    const candRim = rims[ri];
    const rAlongX = Math.abs(Math.cos(candRim.angle)) > Math.abs(Math.sin(candRim.angle));
    for (let ti = 0; ti < thinCandidates.length && trials.length < maxTrials; ti++) {
      const thin = thinCandidates[ti];
      const stripDepth = thin * Math.max(2, candRim.depth) * 0.95;
      for (let si = 0; si < sides.length && trials.length < maxTrials; si++) {
        const edge = sides[si];
        const cos = Math.cos(edge.angle);
        const sin = Math.sin(edge.angle);
        const wide = Math.min(thin * 4.9, Math.max(thin, (edge.len * 0.92) / Math.max(1, candRim.length)));
        const sx = rAlongX ? wide : thin;
        const sy = rAlongX ? thin : wide;
        const localAngle = Math.atan2(sy * Math.sin(candRim.angle), sx * Math.cos(candRim.angle));
        const span = candRim.length * Math.hypot(sx * Math.cos(candRim.angle), sy * Math.sin(candRim.angle));
        const count = Math.max(1, Math.ceil(edge.len / (span * 0.88)));
        const newStrips: Pose[] = [];
        for (let j = 0; j < count; j++) {
          const along = Math.min(Math.max(span * 0.505, ((j + 0.5) * edge.len) / count), edge.len - span * 0.505);
          const pos = { x: edge.a.x + cos * along - sin * 0.0008, y: edge.a.y + sin * along + cos * 0.0008 };
          const p = place(candRim.m, pos, sx, sy, edge.angle - localAngle, candRim.pivot);
          if (contained(p, shape)) newStrips.push(p);
        }
        if (!newStrips.length) continue;

        const victims: number[] = [];
        for (let i = 0; i < stack.length; i++) {
          const p = stack[i];
          if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > thin * 1.4) continue;
          if (soleMaskOf(p) > 24) continue;
          const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
          const along = (c.x - edge.a.x) * cos + (c.y - edge.a.y) * sin;
          const dist = (c.y - edge.a.y) * cos - (c.x - edge.a.x) * sin;
          const halfThick = Math.min(Math.abs(p.sx) * p.m.width, Math.abs(p.sy) * p.m.height) * 0.5;
          if (
            along >= -0.05 &&
            along <= edge.len + 0.05 &&
            dist >= -0.05 &&
            dist + halfThick * 0.5 <= stripDepth * 1.15
          ) {
            victims.push(i);
          }
        }
        if (victims.length >= newStrips.length + 1) {
          if (victims.length >= newStrips.length + 2) {
            const sorted = victims.slice().sort((a, b) => (soleSolidOf(stack[a]) + soleMaskOf(stack[a])) - (soleSolidOf(stack[b]) + soleMaskOf(stack[b])));
            const dropCount = Math.min(sorted.length, newStrips.length + Math.max(1, Math.floor((sorted.length - newStrips.length) * 0.7)));
            const dropSet = new Set(sorted.slice(0, dropCount));
            const insertAt = Math.min(...dropSet);
            const outSub: Pose[] = [];
            for (let i = 0; i < stack.length; i++) {
              if (i === insertAt) outSub.push(...newStrips);
              if (!dropSet.has(i)) outSub.push(stack[i]);
            }
            pushTrial(`pA:s${si}:r${ri}:t${ti}:sub`, outSub);
          }
          const insertAt = victims[0];
          const dropAll = new Set(victims);
          const outAll: Pose[] = [];
          for (let i = 0; i < stack.length; i++) {
            if (i === insertAt) outAll.push(...newStrips);
            if (!dropAll.has(i)) outAll.push(stack[i]);
          }
          pushTrial(`pA:s${si}:r${ri}:t${ti}:all`, outAll);
        }
      }
    }
  }

  // Part B: collinear small-square chain -> 1 elongated strip replacement
  const smallCap = floorScale * 1.6;
  const smallIndices: number[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) <= smallCap && soleMaskOf(p) <= 16) {
      smallIndices.push(i);
    }
  }
  const usedInChain = new Set<number>();
  for (let si = 0; si < smallIndices.length; si++) {
    const seedIdx = smallIndices[si];
    if (usedInChain.has(seedIdx)) continue;
    const seed = stack[seedIdx];
    const alongSeedX = Math.abs(seed.sx) * seed.m.width >= Math.abs(seed.sy) * seed.m.height;
    const tx = alongSeedX ? seed.cos : -seed.sin;
    const ty = alongSeedX ? seed.sin : seed.cos;
    const nx = -ty;
    const ny = tx;
    const seedCenter = toWorld(seed, { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 });
    const seedT = seedCenter.x * tx + seedCenter.y * ty;
    const seedN = seedCenter.x * nx + seedCenter.y * ny;
    const seedHalf = (alongSeedX ? seed.m.width * Math.abs(seed.sx) : seed.m.height * Math.abs(seed.sy)) * 0.5;

    const chain: { idx: number; tLo: number; tHi: number; nMid: number; thick: number }[] = [{
      idx: seedIdx,
      tLo: seedT - seedHalf,
      tHi: seedT + seedHalf,
      nMid: seedN,
      thick: Math.min(Math.abs(seed.sx), Math.abs(seed.sy))
    }];

    for (let sj = si + 1; sj < smallIndices.length && chain.length < 8; sj++) {
      const qIdx = smallIndices[sj];
      if (usedInChain.has(qIdx)) continue;
      const q = stack[qIdx];
      if (q.m !== seed.m) continue;
      if (Math.abs(Math.cos(((q.deg - seed.deg) * Math.PI) / 180)) <= 0.94) continue;
      const c = toWorld(q, { x: q.m.originX + q.m.width / 2, y: q.m.originY + q.m.height / 2 });
      const qN = c.x * nx + c.y * ny;
      if (Math.abs(qN - seedN) > 0.25) continue;
      const qT = c.x * tx + c.y * ty;
      const qHalf = (alongSeedX ? q.m.width * Math.abs(q.sx) : q.m.height * Math.abs(q.sy)) * 0.5;
      chain.push({
        idx: qIdx,
        tLo: qT - qHalf,
        tHi: qT + qHalf,
        nMid: qN,
        thick: Math.min(Math.abs(q.sx), Math.abs(q.sy))
      });
    }

    if (chain.length < 2) continue;
    chain.sort((a, b) => a.tLo - b.tLo);
    const minT = chain[0].tLo;
    const maxT = chain[chain.length - 1].tHi;
    const avgN = chain.reduce((acc, s) => acc + s.nMid, 0) / chain.length;
    const maxThick = Math.max(floorScale, ...chain.map((s) => s.thick));
    const spanDim = alongSeedX ? seed.m.width : seed.m.height;
    const neededLen = (maxT - minT) / Math.max(1, spanDim);
    const clampedLen = Math.min(4.9 * maxThick, Math.max(floorScale, neededLen));
    if (clampedLen < neededLen * 0.85) continue;

    const midT = (minT + maxT) * 0.5;
    const worldCenter = { x: midT * tx + avgN * nx, y: midT * ty + avgN * ny };
    const csx = alongSeedX ? clampedLen * Math.sign(seed.sx || 1) : maxThick * Math.sign(seed.sx || 1);
    const csy = alongSeedX ? maxThick * Math.sign(seed.sy || 1) : clampedLen * Math.sign(seed.sy || 1);
    const pivot = { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 };
    const host = place(seed.m, worldCenter, csx, csy, (seed.deg * Math.PI) / 180, pivot);
    if (!contained(host, shape)) continue;

    const dropSet = new Set(chain.map((s) => s.idx));
    for (const idx of dropSet) usedInChain.add(idx);
    const insertAt = Math.min(...dropSet);
    const out: Pose[] = [];
    for (let i = 0; i < stack.length; i++) {
      if (i === insertAt) out.push(host);
      if (!dropSet.has(i)) out.push(stack[i]);
    }
    pushTrial(`pB:${seedIdx}:${chain.length}`, out);
  }

  // Part D: Arc Collapse — replace >= 4 small layers along a smooth polygon arc with 1–3 curved sprites.
  if (trials.length < maxTrials) {
    const arcs = findPolygonArcs(shape);
    const curved = arcs.length ? findCurvedMaterials(rebuildCtx.pool, rebuildCtx.white, rebuildCtx.threshold) : [];
    const smallArcCap = Math.max(0.14, floorScale * 2.8);
    for (let ai = 0; ai < arcs.length && trials.length < maxTrials; ai++) {
      const arc = arcs[ai];
      const pts = arc.points;
      const victims: number[] = [];
      for (let i = 0; i < stack.length; i++) {
        const p = stack[i];
        if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > smallArcCap) continue;
        if (soleMaskOf(p) > 20) continue;
        const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
        let near = false;
        for (let pi = 0; pi < pts.length - 1; pi++) {
          const a = pts[pi];
          const b = pts[pi + 1];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy);
          if (len < 1e-3) continue;
          const along = ((c.x - a.x) * dx + (c.y - a.y) * dy) / len;
          const dist = ((c.y - a.y) * dx - (c.x - a.x) * dy) / len;
          if (along >= -0.2 && along <= len + 0.2 && dist >= -0.05 && dist <= 1.2) {
            near = true;
            break;
          }
        }
        if (near) victims.push(i);
      }
      if (victims.length < 4) continue;
      const dropSet = new Set(victims);
      const insertAt = victims[0];
      for (let ci = 0; ci < Math.min(2, curved.length) && trials.length < maxTrials; ci++) {
        const cs = curved[ci];
        const alongX = Math.abs(Math.cos(cs.arcAngle)) >= Math.abs(Math.sin(cs.arcAngle));
        for (const subCount of [2, 3, 1]) {
          const segCount = Math.min(subCount, Math.max(1, pts.length - 1));
          const perSub = (pts.length - 1) / segCount;
          const placed: Pose[] = [];
          for (let si = 0; si < segCount; si++) {
            const i0 = Math.floor(si * perSub);
            const i1 = Math.min(pts.length - 1, Math.max(i0 + 1, Math.ceil((si + 1) * perSub)));
            const p0 = pts[i0];
            const p1 = pts[i1];
            const cdx = p1.x - p0.x;
            const cdy = p1.y - p0.y;
            const chordLen = Math.hypot(cdx, cdy);
            if (chordLen < 0.2) continue;
            const chordAngle = Math.atan2(cdy, cdx);
            const nx = -cdy / chordLen;
            const ny = cdx / chordLen;
            let apex = { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 };
            let maxSag = 0;
            for (let j = i0 + 1; j < i1; j++) {
              const d = Math.abs((pts[j].x - p0.x) * nx + (pts[j].y - p0.y) * ny);
              if (d > maxSag) {
                maxSag = d;
                apex = pts[j];
              }
            }
            const alongScale = Math.max(floorScale, chordLen / Math.max(1, cs.arcSpan));
            const thinScale = Math.max(floorScale, alongScale / 4.2);
            let sx = alongX ? alongScale : thinScale;
            let sy = alongX ? thinScale : alongScale;
            if (sx > sy * 4.95) sx = sy * 4.95;
            if (sy > sx * 4.95) sy = sx * 4.95;
            const localAngle = Math.atan2(sy * Math.sin(cs.arcAngle), sx * Math.cos(cs.arcAngle));
            const p = place(cs.m, { x: apex.x + nx * 0.002, y: apex.y + ny * 0.002 }, sx, sy, chordAngle - localAngle, cs.arcMid);
            if (contained(p, shape)) placed.push(p);
          }
          if (!placed.length || placed.length >= victims.length) continue;
          const out: Pose[] = [];
          for (let i = 0; i < stack.length; i++) {
            if (i === insertAt) out.push(...placed);
            if (!dropSet.has(i)) out.push(stack[i]);
          }
          pushTrial(`pD:a${ai}:c${ci}:s${subCount}`, out);
        }
      }
    }
  }

  return trials.reverse();
}

function proposeCoalesce(
  stack: readonly Pose[],
  shape: Shape | undefined,
  minScale: number,
  cursor: number,
  hasReport: boolean,
  soleSolidOf: (p: Pose) => number
): Pose[] | null {
  if (!shape || stack.length < 2) return null;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const candidates: number[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > 0.25) continue;
    if (hasReport && soleSolidOf(p) > 600) continue;
    candidates.push(i);
  }
  if (candidates.length < 2) return null;
  if (hasReport) {
    candidates.sort((a, b) => soleSolidOf(stack[a]) - soleSolidOf(stack[b]));
  }

  const seedIdx = candidates[cursor % candidates.length];
  const seed = stack[seedIdx];
  const alongX = Math.abs(seed.sx) * seed.m.width >= Math.abs(seed.sy) * seed.m.height;
  const tx = alongX ? seed.cos : -seed.sin;
  const ty = alongX ? seed.sin : seed.cos;
  const nx = -ty;
  const ny = tx;
  const seedCenter = toWorld(seed, { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 });
  const seedHalfLen = (alongX ? seed.m.width * Math.abs(seed.sx) : seed.m.height * Math.abs(seed.sy)) * 0.5;
  const seedT = seedCenter.x * tx + seedCenter.y * ty;
  const seedN = seedCenter.x * nx + seedCenter.y * ny;

  interface Strip { idx: number; tLo: number; tHi: number; nMid: number; thick: number }
  const group: Strip[] = [{
    idx: seedIdx,
    tLo: seedT - seedHalfLen,
    tHi: seedT + seedHalfLen,
    nMid: seedN,
    thick: Math.abs(alongX ? seed.sy : seed.sx)
  }];

  for (let i = 0; i < stack.length && group.length < 8; i++) {
    if (i === seedIdx) continue;
    const q = stack[i];
    if (q.m !== seed.m) continue;
    if (Math.abs(Math.cos(((q.deg - seed.deg) * Math.PI) / 180)) < 0.94) continue;
    const qAlongX = Math.abs(q.sx) * q.m.width >= Math.abs(q.sy) * q.m.height;
    if (qAlongX !== alongX) continue;
    const c = toWorld(q, { x: q.m.originX + q.m.width / 2, y: q.m.originY + q.m.height / 2 });
    const qN = c.x * nx + c.y * ny;
    if (Math.abs(qN - seedN) > 0.35) continue;
    const qT = c.x * tx + c.y * ty;
    const qHalfLen = (alongX ? q.m.width * Math.abs(q.sx) : q.m.height * Math.abs(q.sy)) * 0.5;
    if (qT - qHalfLen > seedT + seedHalfLen + 2.5 || qT + qHalfLen < seedT - seedHalfLen - 2.5) continue;
    group.push({
      idx: i,
      tLo: qT - qHalfLen,
      tHi: qT + qHalfLen,
      nMid: qN,
      thick: Math.abs(alongX ? q.sy : q.sx)
    });
  }

  if (group.length < 2) return null;
  group.sort((a, b) => a.tLo - b.tLo);
  const seedPos = group.findIndex((s) => s.idx === seedIdx);
  let lo = seedPos;
  let hi = seedPos;
  while (hi + 1 < group.length && hi - lo + 1 < 5 && group[hi + 1].tLo <= group[hi].tHi + 0.6) hi++;
  while (lo > 0 && hi - lo + 1 < 5 && group[lo].tLo <= group[lo - 1].tHi + 0.6) lo--;
  if (hi === lo) return null;

  const spanDim = alongX ? seed.m.width : seed.m.height;
  for (let end = hi; end > lo; end--) {
    const cluster = group.slice(lo, end + 1);
    const minT = Math.min(...cluster.map((s) => s.tLo));
    const maxT = Math.max(...cluster.map((s) => s.tHi));
    const avgN = cluster.reduce((sum, s) => sum + s.nMid, 0) / cluster.length;
    const maxThick = Math.max(floorScale, ...cluster.map((s) => s.thick));
    const neededLenScale = (maxT - minT) / Math.max(1, spanDim);
    const clampedLenScale = Math.min(4.95 * maxThick, Math.max(floorScale, neededLenScale));
    if (clampedLenScale < neededLenScale * 0.92) continue;

    const midT = (minT + maxT) * 0.5;
    const worldCenter = { x: midT * tx + avgN * nx, y: midT * ty + avgN * ny };
    const sx = alongX ? clampedLenScale * Math.sign(seed.sx || 1) : maxThick * Math.sign(seed.sx || 1);
    const sy = alongX ? maxThick * Math.sign(seed.sy || 1) : clampedLenScale * Math.sign(seed.sy || 1);
    const pivot = { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 };
    const host = place(seed.m, worldCenter, sx, sy, (seed.deg * Math.PI) / 180, pivot);
    if (!contained(host, shape)) continue;

    const dropSet = new Set<number>(cluster.map((s) => s.idx));
    const insertAt = Math.min(...cluster.map((s) => s.idx));
    const out: Pose[] = [];
    for (let i = 0; i < stack.length; i++) {
      if (i === insertAt) out.push(host);
      if (!dropSet.has(i)) out.push(stack[i]);
    }
    if (out.length < stack.length) return out;
  }
  return null;
}

function proposeAbsorbMerge(
  stack: readonly Pose[],
  shape: Shape | undefined,
  minScale: number,
  cursor: number,
  hasReport: boolean,
  soleSolidOf: (p: Pose) => number
): Pose[] | null {
  if (!shape || stack.length < 2) return null;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const boxes = stack.map(poseBounds);

  let order: number[];
  if (hasReport) {
    order = stack
      .map((_, i) => i)
      .filter((i) => soleSolidOf(stack[i]) <= 1200)
      .sort((a, b) => soleSolidOf(stack[a]) - soleSolidOf(stack[b]) || boxes[a].area - boxes[b].area);
    if (!order.length) order = stack.map((_, i) => i).sort((a, b) => boxes[a].area - boxes[b].area);
  } else {
    order = stack.map((_, i) => i).sort((a, b) => boxes[a].area - boxes[b].area);
  }

  const victimIdx = order[cursor % order.length];
  const victim = stack[victimIdx];
  const vBox = boxes[victimIdx];

  const neighbors: number[] = [];
  for (let i = 0; i < stack.length; i++) {
    if (i === victimIdx) continue;
    if (boxDistance(vBox, boxes[i]) < 0.15) neighbors.push(i);
  }
  if (!neighbors.length) return null;

  neighbors.sort((a, b) => {
    const pa = stack[a], pb = stack[b];
    const sameA = pa.m === victim.m ? 1 : 0;
    const sameB = pb.m === victim.m ? 1 : 0;
    if (sameA !== sameB) return sameB - sameA;
    const alignA = Math.abs(Math.cos(((pa.deg - victim.deg) * Math.PI) / 180));
    const alignB = Math.abs(Math.cos(((pb.deg - victim.deg) * Math.PI) / 180));
    return alignB - alignA || boxes[b].area - boxes[a].area;
  });

  const growFactors = [1.08, 1.2, 1.38, 1.65];
  const mode = Math.floor(cursor / 4) % 3;
  const factor = growFactors[cursor % growFactors.length];
  const shiftFrac = (cursor % 2) ? 0.25 : 0.5;

  // 2-neighbor dual-grow: expand both closest neighbors slightly while removing victimIdx.
  if (cursor % 3 === 2 && neighbors.length >= 2) {
    const h0Idx = neighbors[0];
    const h1Idx = neighbors[1];
    const makeExpanded = (host: Pose, hBox: Box): Pose | null => {
      const nsx = host.sx * 1.14;
      const nsy = host.sy * 1.14;
      if (Math.min(Math.abs(nsx), Math.abs(nsy)) < floorScale) return null;
      if (Math.abs(nsx) > Math.abs(nsy) * 5 || Math.abs(nsy) > Math.abs(nsx) * 5) return null;
      const dx = (vBox.cx - hBox.cx) * 0.25;
      const dy = (vBox.cy - hBox.cy) * 0.25;
      const spriteCenter = { x: host.m.originX + host.m.width / 2, y: host.m.originY + host.m.height / 2 };
      const next = place(host.m, { x: hBox.cx + dx, y: hBox.cy + dy }, nsx, nsy, (host.deg * Math.PI) / 180, spriteCenter);
      return contained(next, shape) ? next : null;
    };
    const next0 = makeExpanded(stack[h0Idx], boxes[h0Idx]);
    const next1 = makeExpanded(stack[h1Idx], boxes[h1Idx]);
    if (next0 && next1) {
      const out = stack.slice();
      out[h0Idx] = next0;
      out[h1Idx] = next1;
      out.splice(victimIdx, 1);
      return out;
    }
  }

  for (const hostIdx of neighbors.slice(0, 4)) {
    const host = stack[hostIdx];
    const hBox = boxes[hostIdx];
    const nsx = host.sx * (mode === 1 ? 1 : factor);
    const nsy = host.sy * (mode === 0 ? 1 : factor);
    if (Math.min(Math.abs(nsx), Math.abs(nsy)) < floorScale) continue;
    if (Math.abs(nsx) > Math.abs(nsy) * 5 || Math.abs(nsy) > Math.abs(nsx) * 5) continue;
    const dx = (vBox.cx - hBox.cx) * shiftFrac;
    const dy = (vBox.cy - hBox.cy) * shiftFrac;
    const spriteCenter = { x: host.m.originX + host.m.width / 2, y: host.m.originY + host.m.height / 2 };
    const nextHost = place(
      host.m,
      { x: hBox.cx + dx, y: hBox.cy + dy },
      nsx,
      nsy,
      (host.deg * Math.PI) / 180,
      spriteCenter
    );
    if (!contained(nextHost, shape)) continue;
    const out = stack.slice();
    out[hostIdx] = nextHost;
    out.splice(victimIdx, 1);
    return out;
  }

  return null;
}

export function createCompactor(
  shape?: Shape,
  minScale = ORIGINAL_DECO_MIN_SCALE,
  rankRedundancy?: (checked: Checked) => RedundancyReport,
  rebuildCtx?: RebuildContext,
  getDropBudget?: () => CompactDropBudget
) {
  let stage: Stage = 'trim_dupes';
  let initialized = false;
  let dupesLoaded = false;
  let activeDupe: DupeTask | null = null;
  let dupeQueue: DupeTask[] = [];
  let pendingDupeDrop = 0;

  let queue: Pose[][] = [];
  let pendingPass: 'zero' | 'budget' | null = null;
  let triedZeroLoss = new WeakSet<Pose>();
  let triedBudgetDrop = new WeakSet<Pose>();
  let rebuildQueue: RebuildEntry[] = [];
  let rebuildLoaded = false;
  let rebuildWins = 0;
  let triedRebuildKeys = new Set<string>();
  let staircaseDone = false;
  let pending: Pose[] | undefined;
  let pendingBase: Pose[] | undefined;

  let hasCachedReport = false;
  let soleSolidByPose = new WeakMap<Pose, number>();
  let soleMaskByPose = new WeakMap<Pose, number>();
  let sinceLastReportRemoved = 0;

  let coalesceCursor = 0;
  let coalesceAttempts = 0;
  let coalesceWins = 0;
  let absorbCursor = 0;
  let absorbAttempts = 0;
  let mergeWins = 0;
  let proposeWins = 0;
  let idleTicks = 0;

  const soleSolidOf = (p: Pose) => soleSolidByPose.get(p) ?? 0;
  const soleMaskOf = (p: Pose) => soleMaskByPose.get(p) ?? 0;

  const invalidateReport = () => {
    hasCachedReport = false;
    sinceLastReportRemoved = 0;
  };

  const ensureReport = (current: Checked): boolean => {
    if (!rankRedundancy) return false;
    if (hasCachedReport && sinceLastReportRemoved < 8) return true;
    const report = rankRedundancy(current);
    const nextSolid = new WeakMap<Pose, number>();
    const nextMask = new WeakMap<Pose, number>();
    for (let i = 0; i < current.stack.length; i++) {
      const p = current.stack[i];
      nextSolid.set(p, report.soleSolid[i]);
      nextMask.set(p, report.soleMask[i]);
    }
    soleSolidByPose = nextSolid;
    soleMaskByPose = nextMask;
    hasCachedReport = true;
    sinceLastReportRemoved = 0;
    return true;
  };

  const enqueueRankedPrune = (current: Checked): boolean => {
    const stack = current.stack;
    const ok = ensureReport(current);
    if (!ok) {
      const fallback = buildFallbackChunks(stack, minScale);
      if (fallback.length > 0) {
        queue = fallback;
        return true;
      }
      return false;
    }

    // Pass 1A: zero-loss layers (soleSolid === 0 && soleMask <= 16), skipping already-failed singletons
    // and never queuing all copies of an identical poseKey pair in the same batch.
    const keyCounts1A = new Map<string, number>();
    for (let i = 0; i < stack.length; i++) {
      const k = poseKey(stack[i]);
      keyCounts1A.set(k, (keyCounts1A.get(k) ?? 0) + 1);
    }
    const keyQueued1A = new Map<string, number>();
    const zeroStrict: Pose[] = [];
    const zeroLowMask: Pose[] = [];
    for (let i = 0; i < stack.length; i++) {
      const p = stack[i];
      if (triedZeroLoss.has(p)) continue;
      if (soleSolidOf(p) !== 0) continue;
      const mask = soleMaskOf(p);
      if (mask > 16) continue;
      const k = poseKey(p);
      const totalCopies = keyCounts1A.get(k) ?? 1;
      const alreadyQueued = keyQueued1A.get(k) ?? 0;
      if (totalCopies > 1 && alreadyQueued + 1 >= totalCopies) continue;
      keyQueued1A.set(k, alreadyQueued + 1);
      if (mask === 0) zeroStrict.push(p);
      else zeroLowMask.push(p);
    }
    if (zeroStrict.length > 0 || zeroLowMask.length > 0) {
      const byScale = (a: Pose, b: Pose) => {
        const sa = Math.min(Math.abs(a.sx), Math.abs(a.sy));
        const sb = Math.min(Math.abs(b.sx), Math.abs(b.sy));
        const ba = sa < minScale ? 0 : 1;
        const bb = sb < minScale ? 0 : 1;
        return ba - bb || sa - sb;
      };
      zeroStrict.sort(byScale);
      zeroLowMask.sort((a, b) => soleMaskOf(a) - soleMaskOf(b) || byScale(a, b));
      const batches: Pose[][] = [];
      if (zeroStrict.length > 0) batches.push(...packDisjointBatches(zeroStrict, 48));
      if (zeroLowMask.length > 0) batches.push(...packDisjointBatches(zeroLowMask, 8));
      queue = batches;
      pendingPass = 'zero';
      return true;
    }

    // Pass 1B: silhouette-guarded micro-drop (protects structural outer-edge strips from being chewed away)
    const budget = getDropBudget?.();
    if (budget?.allowDrop && budget.remainingCells4x > 0) {
      const keyCounts = new Map<string, number>();
      for (let i = 0; i < stack.length; i++) {
        const k = poseKey(stack[i]);
        keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
      }
      const perLayerCap = budget.maxSingleLayerDrop2x !== undefined
        ? Math.min(budget.remainingCells4x, budget.maxSingleLayerDrop2x)
        : Math.min(budget.remainingCells4x, 45);
      const structuralCap = Math.max(4, Math.floor(perLayerCap * 0.35));
      const soft: { p: Pose; cost: number; mask: number; score: number; isDup: number; sizeTier: number; scale: number }[] = [];
      for (let i = 0; i < stack.length; i++) {
        const p = stack[i];
        if (triedBudgetDrop.has(p)) continue;
        const mask = soleMaskOf(p);
        if (mask > 32) continue;
        const cost = soleSolidOf(p);
        if (cost > perLayerCap) continue;
        const scale = Math.min(Math.abs(p.sx), Math.abs(p.sy));
        const isDup = (keyCounts.get(poseKey(p)) ?? 1) >= 2 ? 0 : 1;
        // Strongly protect structural (>= 0.12) non-duplicate strips from blind deletion.
        if (scale >= 0.12 && isDup === 1 && cost > structuralCap) continue;
        const sizeTier = scale < 0.09 ? 0 : scale < 0.12 ? 1 : 2;
        soft.push({
          p,
          cost,
          mask,
          score: cost + mask * 0.5,
          isDup,
          sizeTier,
          scale
        });
      }
      if (soft.length > 0) {
        soft.sort((a, b) => a.isDup - b.isDup || a.sizeTier - b.sizeTier || a.score - b.score || a.scale - b.scale);
        const batchCostCap = Math.max(1, Math.min(Math.floor(budget.remainingCells4x * 0.35), perLayerCap * 3));
        const batches: Pose[][] = [];
        const batchBoxes: Box[][] = [];
        const batchCosts: number[] = [];
        const batchMax: number[] = [];
        for (const item of soft) {
          const b = poseBounds(item.p);
          const allowBatch = item.mask <= 4 && item.sizeTier === 0 && item.cost <= batchCostCap ? 8 : 2;
          let placed = false;
          if (item.cost <= batchCostCap) {
            for (let bi = 0; bi < batches.length; bi++) {
              if (batches[bi].length >= Math.min(batchMax[bi], allowBatch)) continue;
              if (batchCosts[bi] + item.cost > batchCostCap) continue;
              const existing = batchBoxes[bi];
              let overlaps = false;
              for (let j = 0; j < existing.length; j++) {
                if (boxesOverlap(b, existing[j])) { overlaps = true; break; }
              }
              if (!overlaps) {
                batches[bi].push(item.p);
                batchBoxes[bi].push(b);
                batchCosts[bi] += item.cost;
                batchMax[bi] = Math.min(batchMax[bi], allowBatch);
                placed = true;
                break;
              }
            }
          }
          if (!placed) {
            batches.push([item.p]);
            batchBoxes.push([b]);
            batchCosts.push(item.cost);
            batchMax.push(allowBatch);
          }
        }
        // Reverse so lowest-cost tiny confetti batches pop first.
        queue = batches.reverse();
        pendingPass = 'budget';
        return true;
      }
    }

    pendingPass = null;
    return false;
  };

  const enterRankedPrune = () => {
    stage = 'ranked_prune';
    initialized = false;
    pendingPass = null;
    queue = [];
  };

  const ensureQueue = (current: Checked): boolean => {
    while (queue.length === 0) {
      if (stage === 'ranked_prune') {
        if (!initialized) {
          initialized = true;
          if (enqueueRankedPrune(current)) return true;
        } else {
          if (sinceLastReportRemoved >= 6 && rankRedundancy) invalidateReport();
          if (pendingPass === 'zero' && !staircaseDone && shape && rebuildCtx?.pool.length && hasStaircaseSide(current.stack, shape, minScale)) {
            stage = 'rebuild_rim';
            staircaseDone = true;
            rebuildLoaded = false;
            rebuildWins = 0;
            return false;
          }
          if (enqueueRankedPrune(current)) return true;
        }
        stage = shape && rebuildCtx?.pool.length ? 'rebuild_rim' : 'coalesce';
        rebuildLoaded = false;
        rebuildWins = 0;
        coalesceAttempts = 0;
        coalesceWins = 0;
        return false;
      }
      return false;
    }
    return true;
  };

  const buildDupeTrial = (stack: Pose[], task: DupeTask): Pose[] | null => {
    const indices: number[] = [];
    for (let i = 0; i < stack.length; i++) {
      if (poseKey(stack[i]) === task.key) indices.push(i);
    }
    if (indices.length < 2) return null;
    const drop = Math.max(1, Math.min(task.dropCount, indices.length - 1));
    const dropSet = new Set<number>(indices.slice(0, drop));
    const out: Pose[] = [];
    for (let i = 0; i < stack.length; i++) {
      if (!dropSet.has(i)) out.push(stack[i]);
    }
    if (out.length === stack.length || out.length === 0) return null;
    pendingDupeDrop = drop;
    return out;
  };

  return {
    getStage(): Stage {
      return stage;
    },
    isIdle(): boolean {
      return stage === 'idle';
    },
    reset() {
      stage = 'trim_dupes';
      initialized = false;
      dupesLoaded = false;
      activeDupe = null;
      dupeQueue = [];
      pendingDupeDrop = 0;
      queue = [];
      pendingPass = null;
      triedZeroLoss = new WeakSet<Pose>();
      triedBudgetDrop = new WeakSet<Pose>();
      rebuildQueue = [];
      rebuildLoaded = false;
      rebuildWins = 0;
      triedRebuildKeys = new Set<string>();
      staircaseDone = false;
      pending = undefined;
      pendingBase = undefined;
      invalidateReport();
      coalesceAttempts = 0;
      coalesceWins = 0;
      absorbAttempts = 0;
      mergeWins = 0;
      proposeWins = 0;
      idleTicks = 0;
    },
    onAccepted(checked: Checked, viaPropose: boolean) {
      let delta = 0;
      if (pendingBase) delta = Math.max(0, pendingBase.length - checked.stack.length);
      pending = undefined;
      pendingBase = undefined;
      sinceLastReportRemoved += delta;
      if (delta >= 2 || sinceLastReportRemoved >= 4) {
        triedZeroLoss = new WeakSet<Pose>();
        triedBudgetDrop = new WeakSet<Pose>();
      }

      if (stage === 'trim_dupes' && activeDupe) {
        const remainingCount = checked.stack.reduce((acc, p) => acc + (poseKey(p) === activeDupe!.key ? 1 : 0), 0);
        if (remainingCount < 2) {
          activeDupe = null;
        } else {
          // Try trimming another chunk of the same group using binary step
          const nextDrop = Math.min(pendingDupeDrop, remainingCount - 1);
          activeDupe.dropCount = Math.max(1, nextDrop);
          activeDupe.minTriedOk = nextDrop;
        }
        pendingDupeDrop = 0;
        return;
      }

      if (stage === 'rebuild_rim') {
        rebuildWins++;
        // Rebuild queue freshly against the newly-shortened stack so we never undo a prior win!
        rebuildLoaded = false;
        invalidateReport();
      } else if (stage === 'coalesce') {
        coalesceWins++;
        invalidateReport();
      } else if (stage === 'absorb') {
        mergeWins++;
        invalidateReport();
      }

      if (viaPropose) {
        proposeWins++;
        if (proposeWins >= 8) {
          proposeWins = 0;
          enterRankedPrune();
        }
      }
    },
    next(current: Checked): Pose[] | null {
      const stack = current.stack;
      if (stack.length <= 1) return null;

      // Stage 0: duplicate-group binary trimming (instant wins on 14x/11x/10x stacks!)
      if (stage === 'trim_dupes') {
        if (activeDupe && pendingBase === stack && pendingDupeDrop > 0) {
          // Previous drop count failed: binary-halve down to 1.
          activeDupe.maxTriedFail = pendingDupeDrop;
          if (pendingDupeDrop <= 1) {
            activeDupe = null;
          } else {
            activeDupe.dropCount = Math.max(1, Math.floor(pendingDupeDrop / 2));
          }
          pendingDupeDrop = 0;
          pendingBase = undefined;
        }
        if (!dupesLoaded) {
          dupesLoaded = true;
          const allowDrop = !!getDropBudget?.().allowDrop;
          dupeQueue = collectDupeGroups(stack).map(({ key, count }) => ({
            key,
            dropCount: allowDrop ? count - 1 : Math.max(1, Math.ceil((count - 1) / 2)),
            maxTriedFail: count,
            minTriedOk: 0
          })).reverse();
        }
        while (activeDupe || dupeQueue.length > 0) {
          if (!activeDupe) activeDupe = dupeQueue.pop()!;
          const trial = buildDupeTrial(stack, activeDupe);
          if (trial) {
            pendingBase = stack;
            return trial;
          }
          activeDupe = null;
        }
        enterRankedPrune();
      }

      // If previous ranked_prune batch failed, split in half; if singleton failed, mark tried.
      if (pending && pendingBase === stack) {
        if (pending.length > 1) {
          const mid = Math.ceil(pending.length / 2);
          queue.push(pending.slice(mid), pending.slice(0, mid));
        } else if (pending.length === 1) {
          if (pendingPass === 'zero') triedZeroLoss.add(pending[0]);
          else if (pendingPass === 'budget') triedBudgetDrop.add(pending[0]);
        }
      }
      pending = undefined;
      pendingBase = undefined;

      const stackSet = new Set<Pose>(stack);
      while (ensureQueue(current)) {
        const chunk = queue.pop()!;
        const removeCounts = new Map<Pose, number>();
        let presentCount = 0;
        for (const p of chunk) {
          if (stackSet.has(p)) {
            removeCounts.set(p, (removeCounts.get(p) ?? 0) + 1);
            presentCount++;
          }
        }
        if (presentCount === 0) continue;
        if (presentCount >= stack.length) {
          if (chunk.length > 1) {
            const mid = Math.ceil(chunk.length / 2);
            queue.push(chunk.slice(mid), chunk.slice(0, mid));
          }
          continue;
        }
        const out: Pose[] = [];
        const removed: Pose[] = [];
        for (let i = 0; i < stack.length; i++) {
          const p = stack[i];
          const remaining = removeCounts.get(p) ?? 0;
          if (remaining > 0) {
            removeCounts.set(p, remaining - 1);
            removed.push(p);
          } else {
            out.push(p);
          }
        }
        if (out.length === stack.length || out.length === 0) continue;
        pending = removed;
        pendingBase = stack;
        return out;
      }

      if (stage === 'rebuild_rim' && shape && rebuildCtx?.pool.length) {
        if (!rebuildLoaded) {
          rebuildLoaded = true;
          ensureReport(current);
          rebuildQueue = buildRebuildTrials(stack, shape, minScale, rebuildCtx, soleSolidOf, soleMaskOf, triedRebuildKeys);
        }
        if (rebuildQueue.length > 0) {
          const entry = rebuildQueue.pop()!;
          triedRebuildKeys.add(entry.key);
          return entry.trial;
        }
        if (rebuildWins > 0 && rankRedundancy) {
          rebuildWins = 0;
          enterRankedPrune();
          return null;
        }
        stage = 'coalesce';
        coalesceAttempts = 0;
        coalesceWins = 0;
      }

      if (stage === 'coalesce') {
        const hasRep = ensureReport(current);
        coalesceAttempts++;
        const merged = proposeCoalesce(stack, shape, minScale, coalesceCursor++, hasRep, soleSolidOf);
        if (coalesceWins >= 4 && rankRedundancy) {
          enterRankedPrune();
        } else if (coalesceAttempts >= Math.min(48, Math.max(20, Math.floor(stack.length * 0.5)))) {
          stage = 'absorb';
          absorbAttempts = 0;
          mergeWins = 0;
        }
        if (merged) return merged;
      }

      if (stage === 'absorb') {
        const hasRep = ensureReport(current);
        absorbAttempts++;
        const merged = proposeAbsorbMerge(stack, shape, minScale, absorbCursor++, hasRep, soleSolidOf);
        if (absorbAttempts >= Math.min(96, Math.max(28, stack.length))) {
          if (mergeWins > 0 && rankRedundancy) {
            enterRankedPrune();
          } else {
            stage = 'idle';
            idleTicks = 0;
          }
        }
        if (merged) return merged;
      }

      if (stage === 'idle') {
        idleTicks++;
        if (idleTicks >= 120 && rankRedundancy) {
          idleTicks = 0;
          stage = 'trim_dupes';
          dupesLoaded = false;
          activeDupe = null;
          dupeQueue = [];
          initialized = false;
          pendingPass = null;
          triedZeroLoss = new WeakSet<Pose>();
          triedBudgetDrop = new WeakSet<Pose>();
          queue = [];
        }
      }

      return null;
    }
  };
}
