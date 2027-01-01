import { poseKey } from './edgeBands';
import type { Checked, RedundancyReport } from './precision';
import type { Pose } from './types';

export function zeroUniqueIndices(report: RedundancyReport, count: number): number[] {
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
  let start = 0,
    length = 0,
    bestStart = 0,
    bestLength = 0;
  for (let i = 0; i < count; i++) {
    if (eligible(i)) {
      if (!length) start = i;
      if (++length > bestLength) {
        bestLength = length;
        bestStart = start;
      }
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
    const run = longestRankedRun(current.stack.length, i => report.soleSolid[i] > 0 && report.soleSolid[i] <= 4 && report.soleMask[i] <= 4);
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
      weak = stack
        .map((_, i) => i)
        .filter(i => report.soleMask[i] === 0)
        .sort((a, b) => report.soleSolid[a] - report.soleSolid[b] || a - b)
        .slice(0, 3);
      pending = [];
      seen.clear();
    }
    if (!weak.length) return null;
    if (pending.length) return pending.shift() ?? null;
    const expanded = plan(stack, cells, round++, stack.length + 1);
    if (!expanded || expanded.length !== stack.length + 1 || !stack.every((p, i) => expanded[i + 1] === p)) return null;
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
