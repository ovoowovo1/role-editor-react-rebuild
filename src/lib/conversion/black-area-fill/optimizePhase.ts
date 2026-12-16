import { visibleGaps } from './visibleGaps';
import {
  buildGapMaskForRemoval,
  computeUniqueContributions,
  findSingleReplacementForGap
} from './bootstrapAndGapSearch';
import { emitFillProgress, type BlackAreaFillRunContext } from './coverPhase';
import {
  applyWinnerToGrid,
  buildSafeMaskPrefix,
  evaluatePlacementWithMasks,
  paintCandidateBlackIntoMask,
  verifyStackLegalityFrom
} from './evaluationAndRaster';
import {
  aabbsOverlap,
  buildFillGrid,
  computeCandidateWorldAabb,
  createMulberry32,
  initSubSafeTrans,
  nowMs,
  yieldToUi
} from './gridAndGeometry';
import {
  HEARTBEAT_INTERVAL_MS,
  INTERNAL_MAX_LAYERS,
  SOLID_TRANSMITTANCE_THRESHOLD,
  type FillGrid,
  type PlacedCandidate,
  type VerifiedStackAudit
} from './types';
import {
  findBestWavefrontPlacement,
  refineCandidateWithMasks
} from './wavefrontSearch';

export interface BestSolutionState {
  stack: PlacedCandidate[];
  audit: VerifiedStackAudit;
}

function preservesQuality(grid: FillGrid, previous: VerifiedStackAudit, audit: VerifiedStackAudit, minimum: number) {
  return audit.legal && audit.coveredPixels >= minimum &&
    !visibleGaps(grid, audit.composite, previous.composite).length;
}

export async function runDeterministicReduction(
  ctx: BlackAreaFillRunContext,
  stack: PlacedCandidate[],
  stackAudit: VerifiedStackAudit,
  targetCoveredPixels: number,
  best: BestSolutionState,
  emitOnGlobalBest: boolean
): Promise<{ stack: PlacedCandidate[]; audit: VerifiedStackAudit }> {
  const { grid, materials, strategy, effectivePositionRange, shouldYield } = ctx;
  const isOptTimeUp = () => nowMs() >= ctx.optDeadlineMs;
  let current = stack.slice();
  let currentAudit = stackAudit;
  let improved = true;

  const commitImprovement = (next: PlacedCandidate[], nextAudit: VerifiedStackAudit) => {
    current = next;
    currentAudit = nextAudit;
    improved = true;
    if (
      emitOnGlobalBest &&
      (current.length < best.stack.length ||
        (current.length === best.stack.length && currentAudit.coveredPixels > best.audit.coveredPixels))
    ) {
      best.stack = current.slice();
      best.audit = currentAudit;
      ctx.lastImprovementMs = Math.round(nowMs() - ctx.startMs);
      emitFillProgress(
        ctx,
        'optimize-deterministic',
        current,
        best.stack,
        best.audit.coveredPixels,
        best.audit.composite,
        true
      );
    }
  };

  while (improved && current.length > 1 && !ctx.isAborted() && !ctx.isStopAndApply() && !isOptTimeUp()) {
    improved = false;

    // Pass 1: Strict 1 -> 0 redundancy pruning (O(1) unique-coverage pre-filter).
    const { counts: uniqueCounts } = computeUniqueContributions(current, grid);
    const slackPixels = Math.max(0, currentAudit.coveredPixels - targetCoveredPixels);
    const order = Array.from({ length: current.length }, (_, idx) => idx)
      .filter((idx) => uniqueCounts[idx] <= slackPixels)
      .sort((a, b) => uniqueCounts[a] - uniqueCounts[b] || b - a);

    for (const removeIdx of order) {
      if (ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp()) break;
      if (current.length <= 1 || removeIdx >= current.length) continue;
      const trial = current.slice();
      trial.splice(removeIdx, 1);
      const audit = verifyStackLegalityFrom(trial, removeIdx, grid, effectivePositionRange);
      if (preservesQuality(grid, currentAudit, audit, targetCoveredPixels)) {
        commitImprovement(trial, audit);
        break;
      }
      if (shouldYield && nowMs() - ctx.lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
        emitFillProgress(
          ctx,
          'optimize-deterministic',
          current,
          best.stack,
          best.audit.coveredPixels,
          best.audit.composite,
          false
        );
        await yieldToUi();
      }
    }
    if (improved || ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp()) continue;

    // Pass 2: Remove-1 + Expand-Neighbor (try up to 10 lowest-unique layers).
    const { counts: uCounts2 } = computeUniqueContributions(current, grid);
    const aabbs = current.map((c) => computeCandidateWorldAabb(c.material, c.pose));
    const expandOrder = Array.from({ length: current.length }, (_, idx) => idx)
      .sort((a, b) => uCounts2[a] - uCounts2[b])
      .slice(0, 10);

    const safeScratch = new Uint8Array(grid.width * grid.height);
    const scoreScratch = new Uint8Array(grid.width * grid.height);

    for (const removeIdx of expandOrder) {
      if (ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp() || improved) break;
      const removedSet = new Set([removeIdx]);
      const { gapMask, gapCount, gapAabb } = buildGapMaskForRemoval(current, removedSet, grid, currentAudit.composite);
      if (gapCount <= 0) continue;

      const trialBase = current.slice();
      trialBase.splice(removeIdx, 1);

      const neighbors: number[] = [];
      for (let j = 0; j < trialBase.length; j += 1) {
        const origIdx = j < removeIdx ? j : j + 1;
        if (aabbsOverlap(aabbs[origIdx], gapAabb, 14)) {
          neighbors.push(j);
        }
      }
      neighbors.sort((a, b) => {
        const origA = a < removeIdx ? a : a + 1;
        const origB = b < removeIdx ? b : b + 1;
        return uCounts2[origA] - uCounts2[origB];
      });

      for (let nIdx = 0; nIdx < Math.min(3, neighbors.length); nIdx += 1) {
        if (ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp()) break;
        const j = neighbors[nIdx];
        buildSafeMaskPrefix(trialBase, j, grid, safeScratch);

        scoreScratch.set(gapMask);
        paintCandidateBlackIntoMask(trialBase[j].material, trialBase[j].pose, grid, scoreScratch);

        const baseScore = evaluatePlacementWithMasks(
          trialBase[j].material,
          trialBase[j].pose,
          grid,
          safeScratch,
          scoreScratch,
          effectivePositionRange,
          0,
          false
        );
        if (baseScore < 0) continue;

        const expanded = refineCandidateWithMasks(
          { material: trialBase[j].material, pose: trialBase[j].pose, newBlack: baseScore },
          grid,
          safeScratch,
          scoreScratch,
          effectivePositionRange
        );
        if (expanded.newBlack <= baseScore) continue;

        const trial = trialBase.slice();
        trial[j] = expanded;
        const audit = verifyStackLegalityFrom(trial, Math.min(removeIdx, j), grid, effectivePositionRange);
        if (preservesQuality(grid, currentAudit, audit, targetCoveredPixels)) {
          commitImprovement(trial, audit);
          break;
        }
      }

      if (shouldYield) {
        if (nowMs() - ctx.lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
          emitFillProgress(
            ctx,
            'optimize-deterministic',
            current,
            best.stack,
            best.audit.coveredPixels,
            best.audit.composite,
            false
          );
        }
        await yieldToUi();
      }
    }
    if (improved || ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp()) continue;

    // Pass 3: replace nearby pairs/triples/quads by one or two decorations.
    // Recompute the *remaining* lost pixels after the first replacement, not
    // all pre-existing gaps elsewhere in the target.
    const maxGroups = strategy === 'block-tiling' ? 12 : 8;
    for (const seed of expandOrder.slice(0, maxGroups)) {
      if (improved || ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp()) break;
      const nearby = current.map((entry, idx) => ({ idx, distance:
        Math.hypot(entry.pose.x - current[seed].pose.x, entry.pose.y - current[seed].pose.y)
      })).filter(({ idx }) => idx !== seed && aabbsOverlap(aabbs[seed], aabbs[idx], 3))
        .sort((a, b) => a.distance - b.distance).slice(0, 3);
      const removed = new Set([seed]);
      for (const { idx } of nearby) {
        if (improved || isOptTimeUp() || ctx.isStopAndApply() || ctx.isAborted()) break;
        removed.add(idx);
        const first = Math.min(...removed);
        const trial = current.filter((_, i) => !removed.has(i));
        for (let insert = first; insert < first + Math.min(removed.size - 1, 2); insert++) {
          const gap = buildGapMaskForRemoval(trial, new Set(), grid, currentAudit.composite);
          if (!gap.gapCount) break;
          buildSafeMaskPrefix(trial, insert, grid, safeScratch);
          const replacement = findSingleReplacementForGap(
            gap.gapMask, gap.gapCount, gap.gapAabb, gap.centroidX, gap.centroidY,
            safeScratch, grid, materials, effectivePositionRange
          );
          if (!replacement) break;
          trial.splice(insert, 0, replacement);
          const audit = verifyStackLegalityFrom(trial, first, grid, effectivePositionRange);
          if (preservesQuality(grid, currentAudit, audit, targetCoveredPixels)) {
            commitImprovement(trial, audit);
            break;
          }
        }
        if (shouldYield) await yieldToUi();
      }
    }
  }

  return { stack: current, audit: currentAudit };
}

export async function runContinuousOptimizePhase(
  ctx: BlackAreaFillRunContext,
  targetCoveredPixels: number,
  best: BestSolutionState
): Promise<void> {
  const { grid, targetPoly, dumpPoly, materials, strategy, effectivePositionRange, shouldYield } = ctx;
  const isOptTimeUp = () => nowMs() >= ctx.optDeadlineMs;
  const rng = createMulberry32((grid.targetPixels * 2654435761) ^ (best.stack.length * 97 + 1337));

  if (!ctx.isStopAndApply() && !ctx.isAborted() && best.stack.length > 1) {
    emitFillProgress(
      ctx,
      'optimize-search',
      best.stack,
      best.stack,
      best.audit.coveredPixels,
      best.audit.composite,
      false
    );
  }

  while (
    !ctx.isAborted() &&
    !ctx.isStopAndApply() &&
    best.stack.length > 1 &&
    ctx.trials < ctx.maxOptimizeRounds &&
    !isOptTimeUp()
  ) {
    ctx.trials += 1;

    const restartPeriod = strategy === 'wavefront-lns' ? 6 : 10;
    if (ctx.trials % restartPeriod === 0) {
      // Strategy B: Randomized Greedy Full Restart + Deterministic Compression.
      const restartGrid = buildFillGrid(targetPoly, dumpPoly);
      if (restartGrid) {
        const restartPlaced: PlacedCandidate[] = [];
        let restartUncovered = restartGrid.targetPixels;
        const restartBudget = Math.min(INTERNAL_MAX_LAYERS, best.stack.length + 12);

        for (let stepIdx = 0; stepIdx < restartBudget; stepIdx += 1) {
          if (ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp()) break;
          const covRatio = 1 - restartUncovered / restartGrid.targetPixels;
          if (restartUncovered <= 0 || covRatio >= ctx.targetCoverage) break;
          const tail = covRatio >= 0.80;
          const w = findBestWavefrontPlacement(restartGrid, materials, effectivePositionRange, tail, rng);
          if (!w) break;
          restartPlaced.push(w);
          const restartGain = applyWinnerToGrid(w.material, w.pose, restartGrid);
          restartUncovered = Math.max(0, restartUncovered - restartGain);
          if (shouldYield && stepIdx % 4 === 3) {
            await yieldToUi();
          }
        }

        if (!ctx.isAborted() && !ctx.isStopAndApply() && restartPlaced.length > 0) {
          const audit = verifyStackLegalityFrom(restartPlaced, 0, grid, effectivePositionRange);
          if (preservesQuality(grid, best.audit, audit, targetCoveredPixels)) {
            const compressed = await runDeterministicReduction(
              ctx,
              restartPlaced,
              audit,
              targetCoveredPixels,
              best,
              false
            );
            if (
              compressed.stack.length < best.stack.length ||
              (compressed.stack.length === best.stack.length &&
                compressed.audit.coveredPixels > best.audit.coveredPixels)
            ) {
              best.stack = compressed.stack;
              best.audit = compressed.audit;
              ctx.lastImprovementMs = Math.round(nowMs() - ctx.startMs);
              emitFillProgress(
                ctx,
                'optimize-search',
                best.stack,
                best.stack,
                best.audit.coveredPixels,
                best.audit.composite,
                true
              );
            }
          }
        }
      }
    } else {
      // Strategy A: Large Neighborhood Search (Ruin k spatially close layers, recreate in <= k - 1).
      const n = best.stack.length;
      const maxK = strategy === 'wavefront-lns' ? 9 : 6;
      const k = Math.min(n, 3 + Math.floor(rng() * (maxK - 2)));
      const { counts: uCounts } = computeUniqueContributions(best.stack, grid);
      const aabbs = best.stack.map((c) => computeCandidateWorldAabb(c.material, c.pose));

      const sortedBySmall = Array.from({ length: n }, (_, idx) => idx)
        .sort((a, b) => uCounts[a] - uCounts[b]);
      const seedPool = Math.max(1, Math.ceil(n * 0.65));
      const seedIdx = sortedBySmall[Math.floor(rng() * seedPool)];
      const seedCenterX = (aabbs[seedIdx].minX + aabbs[seedIdx].maxX) * 0.5;
      const seedCenterY = (aabbs[seedIdx].minY + aabbs[seedIdx].maxY) * 0.5;

      const nearest = Array.from({ length: n }, (_, idx) => {
        const cx = (aabbs[idx].minX + aabbs[idx].maxX) * 0.5;
        const cy = (aabbs[idx].minY + aabbs[idx].maxY) * 0.5;
        return { idx, distSq: (cx - seedCenterX) ** 2 + (cy - seedCenterY) ** 2 };
      })
        .sort((a, b) => a.distSq - b.distSq)
        .slice(0, k);

      const ruinedSet = new Set(nearest.map((entry) => entry.idx));
      const survivors: PlacedCandidate[] = [];
      const tempSafe = new Uint8Array(grid.width * grid.height);
      const tempTrans = new Float32Array(grid.width * grid.height);
      const tempSubSafe = new Uint8Array(grid.width * grid.height * 5);
      tempSafe.set(grid.maskDumpSafe);
      for (let idx = 0; idx < grid.width * grid.height; idx += 1) {
        tempTrans[idx] = grid.maskDump[idx] === 1 ? 0 : 1;
      }
      initSubSafeTrans(grid.maskDumpSafe, tempSubSafe);
      let ruinedCount = 0;

      for (let i = 0; i < n; i += 1) {
        if (ruinedSet.has(i)) {
          ruinedCount += 1;
          continue;
        }
        const entry = best.stack[i];
        const ok = evaluatePlacementWithMasks(
          entry.material,
          entry.pose,
          grid,
          tempSafe,
          null,
          effectivePositionRange,
          0,
          false
        );
        if (ok >= 0) {
          survivors.push(entry);
          paintCandidateBlackIntoMask(entry.material, entry.pose, grid, tempSafe, undefined, tempTrans, tempSubSafe);
        } else {
          ruinedCount += 1;
        }
      }

      const refillBudget = ruinedCount - 1;
      if (refillBudget >= 1) {
        const total = grid.width * grid.height;
        let safeCount = 0;
        let uncoveredCount = 0;
        const maskSafe = new Uint8Array(tempSafe);
        const subSafeTrans = new Uint8Array(tempSubSafe);
        const maskUncovered = new Uint8Array(total);
        const blackTransmittance = new Float32Array(tempTrans);
        for (let i = 0; i < total; i += 1) {
          if (maskSafe[i] === 1) safeCount += 1;
          if (grid.maskTarget[i] === 1 && blackTransmittance[i] > SOLID_TRANSMITTANCE_THRESHOLD) {
            maskUncovered[i] = 1;
            uncoveredCount += 1;
          }
        }

        const workGrid: FillGrid = {
          ...grid,
          maskSafe,
          subSafeTrans,
          maskUncovered,
          blackTransmittance,
          safePixels: safeCount
        };

        const recreated = survivors.slice();
        const maxAllowedUncovered = grid.targetPixels - targetCoveredPixels;

        for (let add = 0; add < refillBudget; add += 1) {
          if (ctx.isAborted() || ctx.isStopAndApply() || isOptTimeUp() || uncoveredCount <= maxAllowedUncovered) break;
          const tail = uncoveredCount < Math.max(20, grid.targetPixels * 0.12);
          const w = findBestWavefrontPlacement(workGrid, materials, effectivePositionRange, tail, rng);
          if (!w) break;
          recreated.push(w);
          const gain = applyWinnerToGrid(w.material, w.pose, workGrid);
          uncoveredCount = Math.max(0, uncoveredCount - gain);
        }

        if (
          !ctx.isAborted() &&
          !ctx.isStopAndApply() &&
          uncoveredCount <= maxAllowedUncovered &&
          recreated.length < best.stack.length
        ) {
          const audit = verifyStackLegalityFrom(recreated, 0, grid, effectivePositionRange);
          if (preservesQuality(grid, best.audit, audit, targetCoveredPixels)) {
            const compressed = await runDeterministicReduction(
              ctx,
              recreated,
              audit,
              targetCoveredPixels,
              best,
              false
            );
            if (compressed.stack.length < best.stack.length) {
              best.stack = compressed.stack;
              best.audit = compressed.audit;
              ctx.lastImprovementMs = Math.round(nowMs() - ctx.startMs);
              emitFillProgress(
                ctx,
                'optimize-search',
                best.stack,
                best.stack,
                best.audit.coveredPixels,
                best.audit.composite,
                true
              );
            }
          }
        }
      }
    }

    if (nowMs() - ctx.lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
      emitFillProgress(
        ctx,
        'optimize-search',
        best.stack,
        best.stack,
        best.audit.coveredPixels,
        best.audit.composite,
        false
      );
    }

    if (shouldYield) {
      await yieldToUi();
    }
  }
}
