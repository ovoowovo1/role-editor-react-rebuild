import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import type { RebuildContext } from './compactorTypes';
import { poseKey } from './edgeBands';
import { proposeAbsorbMerge, proposeCoalesce } from './mergeProposals';
import { type PoseBox as Box, boxesOverlap, poseBounds } from './poseBounds';
import type { Checked, RedundancyReport } from './precision';
import { buildFallbackChunks, buildRebuildTrials, collectDupeGroups, hasStaircaseSide, packDisjointBatches, type RebuildEntry } from './rimRebuildTrials';
import type { Pose, Shape } from './types';

export type { RebuildContext };

type Stage = 'trim_dupes' | 'ranked_prune' | 'rebuild_rim' | 'coalesce' | 'absorb' | 'idle';

export interface CompactDropBudget {
  allowDrop: boolean;
  remainingCells4x: number;
  /** Optional silhouette guard capping single-layer loss in 2x cells. */
  maxSingleLayerDrop2x?: number;
}

interface DupeTask {
  key: string;
  dropCount: number;
  maxTriedFail: number;
  minTriedOk: number;
}

function countPoseKeys(stack: readonly Pose[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < stack.length; i++) {
    const k = poseKey(stack[i]);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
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
    const keyCounts = countPoseKeys(stack);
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
      const totalCopies = keyCounts.get(k) ?? 1;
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
      const perLayerCap =
        budget.maxSingleLayerDrop2x !== undefined ? Math.min(budget.remainingCells4x, budget.maxSingleLayerDrop2x) : Math.min(budget.remainingCells4x, 45);
      const structuralCap = Math.max(4, Math.floor(perLayerCap * 0.35));
      const soft: {
        p: Pose;
        cost: number;
        mask: number;
        score: number;
        isDup: number;
        sizeTier: number;
        scale: number;
      }[] = [];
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
                if (boxesOverlap(b, existing[j])) {
                  overlaps = true;
                  break;
                }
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

  const resetDupeAndPruneState = () => {
    stage = 'trim_dupes';
    initialized = false;
    dupesLoaded = false;
    activeDupe = null;
    dupeQueue = [];
    queue = [];
    pendingPass = null;
    triedZeroLoss = new WeakSet<Pose>();
    triedBudgetDrop = new WeakSet<Pose>();
  };

  return {
    getStage(): Stage {
      return stage;
    },
    isIdle(): boolean {
      return stage === 'idle';
    },
    reset() {
      resetDupeAndPruneState();
      pendingDupeDrop = 0;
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
        const dupeKey = activeDupe.key;
        const remainingCount = checked.stack.reduce((acc, p) => acc + (poseKey(p) === dupeKey ? 1 : 0), 0);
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
          dupeQueue = collectDupeGroups(stack)
            .map(({ key, count }) => ({
              key,
              dropCount: allowDrop ? count - 1 : Math.max(1, Math.ceil((count - 1) / 2)),
              maxTriedFail: count,
              minTriedOk: 0
            }))
            .reverse();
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
          resetDupeAndPruneState();
        }
      }

      return null;
    }
  };
}
