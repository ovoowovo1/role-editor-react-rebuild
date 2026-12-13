import { DEFAULT_POSITION_RANGE, MAX_POSITION_RANGE } from '../../constants/editor';
import type {
  BlackAreaFillDraft,
  BlackAreaFillPhase,
  BlackAreaFillStrategyId
} from '../../types/blackAreaFill';
import type { DecorationLayer, PartOption } from '../../types/role';
import { clamp, createId, round } from '../math';
import { validateDumpInsideTarget } from './blackAreaFillGeometry';
import {
  analyzeBlackFillMaterials,
  PIXEL_NON_BLACK,
  type BlackFillMaterial,
  type DecodedAtlasRgba
} from './blackAreaFillMaterials';
import {
  buildGapMaskForRemoval,
  buildOuterShellCandidates,
  computeUniqueContributions,
  findBestEdgeCornerPlacement,
  findExhaustiveCellPlacement,
  findSafeBootstrapPlacement,
  findSingleReplacementForGap
} from './black-area-fill/bootstrapAndGapSearch';
import {
  applyWinnerToGrid,
  buildPreviewFrame,
  buildSafeMaskPrefix,
  evaluatePlacementWithMasks,
  paintCandidateBlackIntoMask,
  verifyStackLegalityFrom
} from './black-area-fill/evaluationAndRaster';
import {
  aabbsOverlap,
  buildFillGrid,
  compareBlackAreaFillCandidates,
  computeCandidateWorldAabb,
  createMulberry32,
  initSubSafeTrans,
  normalizeRotationDegrees,
  nowMs,
  yieldToUi
} from './black-area-fill/gridAndGeometry';
import {
  HEARTBEAT_INTERVAL_MS,
  INTERNAL_MAX_LAYERS,
  SOLID_TRANSMITTANCE_THRESHOLD,
  UNIFIED_CONFIG,
  type BlackAreaFillProgress,
  type BlackAreaFillResult,
  type BlackAreaFillWarning,
  type FillGrid,
  type GenerateBlackAreaFillRunOptions,
  type PlacedCandidate,
  type VerifiedStackAudit
} from './black-area-fill/types';
import {
  extractDominantEdgeAngles,
  findBestWavefrontPlacement,
  refineCandidateWithMasks,
  type WavefrontSearchOptions
} from './black-area-fill/wavefrontSearch';

export type {
  BlackAreaFillProgress,
  BlackAreaFillResult,
  BlackAreaFillWarning,
  GenerateBlackAreaFillRunOptions
};
export { compareBlackAreaFillCandidates };
function toDecorationLayers(placed: readonly PlacedCandidate[]): DecorationLayer[] {
  return placed.map((entry, index) => ({
    id: createId('black-fill'),
    code: entry.material.option.code,
    assetId: entry.material.option.id,
    name: `${entry.material.option.label} #${index + 1}`,
    x: round(entry.pose.x, 3),
    y: round(entry.pose.y, 3),
    scaleX: round(entry.pose.scaleX, 4),
    scaleY: round(entry.pose.scaleY, 4),
    rotation: normalizeRotationDegrees(entry.pose.rotationRad),
    visible: true,
    opacity: 1
  }));
}

export async function generateBlackAreaFillDecos(
  draft: BlackAreaFillDraft,
  decoOptions: readonly PartOption[],
  atlas: DecodedAtlasRgba,
  options: GenerateBlackAreaFillRunOptions
): Promise<BlackAreaFillResult> {
  const startMs = nowMs();
  const strategy: BlackAreaFillStrategyId = options.strategy ?? 'edge-flush';
  const warnings: BlackAreaFillWarning[] = [];
  const targetCoverage = clamp(
    Number.isFinite(options.targetCoverage) ? options.targetCoverage : 1.0,
    0.5,
    1.0
  );
  const positionRange = options.positionRange && options.positionRange > 0
    ? options.positionRange
    : DEFAULT_POSITION_RANGE;
  const shouldYield = options.asyncYield !== false;
  const maxOptimizeRounds = options.maxOptimizeRounds ?? Infinity;
  const maxOptimizeMs = options.maxOptimizeMs ?? Infinity;

  const isAborted = () => Boolean(options.signal?.aborted);
  const isStopAndApply = () => Boolean(options.shouldStopAndApply?.());
  const isSkipToOptimize = () => Boolean(options.shouldSkipToOptimize?.());

  const emptyResult = (cancelled = false): BlackAreaFillResult => ({
    strategy,
    decorations: [],
    coveredRatio: 0,
    targetPixels: 0,
    coveredPixels: 0,
    outsideSpillPixels: 0,
    nonBlackLeakPixels: 0,
    phase1LayerCount: 0,
    phase1Saturated: false,
    trials: 0,
    elapsedMs: Math.round(nowMs() - startMs),
    preview: null,
    cancelled,
    warnings
  });

  const containment = validateDumpInsideTarget(draft.target, draft.dump, 0.5);
  if (!containment.targetClosed || !containment.dumpClosed) {
    return emptyResult(false);
  }
  if (!containment.isContained) {
    warnings.push({ key: 'extra.blackAreaFill.warning.dumpOutsideTarget' });
    return emptyResult(false);
  }

  const targetPoly = containment.targetPolygon;
  const dumpPoly = validateDumpInsideTarget(draft.dump, draft.dump, 0.5).targetPolygon;
  let polyMaxRadius = 0;
  for (const pt of targetPoly) {
    const r = Math.hypot(pt.x, pt.y);
    if (r > polyMaxRadius) polyMaxRadius = r;
  }
  const effectivePositionRange = Math.min(
    MAX_POSITION_RANGE,
    Math.max(positionRange, Math.ceil(polyMaxRadius + 80))
  );

  const poolSize = strategy === 'wavefront-lns' ? 14 : strategy === 'block-tiling' ? 18 : UNIFIED_CONFIG.maxPoolSize;
  const fullMaterials = analyzeBlackFillMaterials(
    decoOptions,
    atlas,
    options.blackThreshold,
    poolSize
  );
  if (!fullMaterials.length) {
    warnings.push({ key: 'extra.blackAreaFill.warning.noMaterials' });
    return emptyResult(false);
  }

  let materials: BlackFillMaterial[];
  if (strategy === 'block-tiling') {
    const byBlock = [...fullMaterials]
      .sort((a, b) => b.blackCount * b.blackRatio * b.blackRatio - a.blackCount * a.blackRatio * a.blackRatio)
      .slice(0, 4);
    const byRatio = [...fullMaterials]
      .sort((a, b) => b.blackRatio - a.blackRatio)
      .slice(0, 4);
    const seenIds = new Set<string>();
    materials = [];
    for (const item of [...byRatio, ...byBlock]) {
      if (seenIds.has(item.option.id)) continue;
      seenIds.add(item.option.id);
      materials.push(item);
      if (materials.length >= 7) break;
    }
  } else {
    materials = fullMaterials;
  }
  const cornerMaterials = fullMaterials.slice(0, Math.min(12, fullMaterials.length));
  const dominantEdgeAngles = extractDominantEdgeAngles(targetPoly, 4);

  const grid = buildFillGrid(targetPoly, dumpPoly);
  if (!grid) {
    return emptyResult(false);
  }

  let phase1LayerCount: number | null = null;
  let phase1Saturated = false;
  let trials = 0;
  let lastImprovementMs = 0;
  let lastHeartbeatAt = startMs;

  const emitProgress = (
    phase: BlackAreaFillPhase,
    currentStack: readonly PlacedCandidate[],
    bestStack: readonly PlacedCandidate[],
    coveredPixels: number,
    composite: Uint8Array,
    includeVisuals: boolean
  ) => {
    if (!options.onProgress) return;
    const elapsed = Math.round(nowMs() - startMs);
    lastHeartbeatAt = nowMs();
    options.onProgress?.({
      strategy,
      phase,
      layerCount: currentStack.length,
      phase1LayerCount,
      phase1Saturated,
      bestLayerCount: bestStack.length,
      coveredRatio: grid.targetPixels > 0 ? coveredPixels / grid.targetPixels : 0,
      targetCoverage,
      outsideSpillPixels: 0,
      nonBlackLeakPixels: 0,
      elapsedMs: elapsed,
      trials,
      lastImprovementMs,
      ...(includeVisuals
        ? {
            decorations: toDecorationLayers(bestStack),
            preview: buildPreviewFrame(grid, composite)
          }
        : {})
    });
  };

  // =========================================================================
  // PHASE 1: Unlimited-layer cover-first until targetCoverage (100%) or saturation.
  // Stage 1A: Strategy-specific cover; Stage 1B: Flush-wall/corner; Stage 1C: Exhaustive cell sealer.
  // =========================================================================
  const placed: PlacedCandidate[] = [];
  let uncoveredRemaining = grid.targetPixels;
  const coveredOverlay = new Uint8Array(grid.width * grid.height);
  const failedExhaustive = new Uint8Array(grid.width * grid.height);
  let stage: 'main' | 'edge' | 'exhaustive' = 'main';
  let consecutiveNoSolidGain = 0;
  let safePixelsAtStageLeave = grid.safePixels;

  const strategySearchOpts: WavefrontSearchOptions =
    strategy === 'block-tiling'
      ? {
          angleOffsets: [0, 0.5, -0.5, Math.PI * 0.5, -Math.PI * 0.5, Math.PI],
          aspectSeeds: [1.0, 2.5, 0.4],
          dominantEdgeAngles,
          blockTilingBoost: true
        }
      : strategy === 'wavefront-lns'
        ? {
            angleOffsets: [0, 0.45, -0.45, 0.95, -0.95, Math.PI]
          }
        : {
            dominantEdgeAngles
          };

  const pendingShell: PlacedCandidate[] =
    strategy === 'outside-in'
      ? buildOuterShellCandidates(grid, cornerMaterials, effectivePositionRange)
      : [];
  const shellScoreMask = strategy === 'outside-in' ? new Uint8Array(grid.width * grid.height) : null;

  const rebuildShellScoreMask = () => {
    if (!shellScoreMask) return;
    shellScoreMask.set(grid.maskUncovered);
    for (const sh of pendingShell) {
      const { material, pose } = sh;
      const cos = Math.cos(pose.rotationRad);
      const sin = Math.sin(pose.rotationRad);
      const a = cos * pose.scaleX;
      const b = sin * pose.scaleX;
      const c = -sin * pose.scaleY;
      const d = cos * pose.scaleY;
      const det = a * d - b * c;
      if (Math.abs(det) <= 1e-12) continue;
      const aabb = computeCandidateWorldAabb(material, pose);
      const gx0 = Math.max(0, Math.floor((aabb.minX - grid.originX) * grid.invStep));
      const gx1 = Math.min(grid.width - 1, Math.floor((aabb.maxX - grid.originX) * grid.invStep));
      const gy0 = Math.max(0, Math.floor((aabb.minY - grid.originY) * grid.invStep));
      const gy1 = Math.min(grid.height - 1, Math.floor((aabb.maxY - grid.originY) * grid.invStep));
      const invDet = 1 / det;
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const wy = grid.originY + (gy + 0.5) * grid.step;
        const dy = wy - pose.y;
        const row = gy * grid.width;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          const idx = row + gx;
          if (grid.maskSafe[idx] === 1 || grid.maskTarget[idx] === 0) continue;
          const wx = grid.originX + (gx + 0.5) * grid.step;
          const dx = wx - pose.x;
          const px = Math.floor((d * dx - c * dy) * invDet - material.originX);
          const py = Math.floor((-b * dx + a * dy) * invDet - material.originY);
          if (px < 0 || px >= material.width || py < 0 || py >= material.height) continue;
          if (material.classes[py * material.width + px] === PIXEL_NON_BLACK) {
            shellScoreMask[idx] = 1;
          }
        }
      }
    }
  };

  const syncCoveredOverlay = () => {
    const total = grid.width * grid.height;
    for (let i = 0; i < total; i += 1) {
      coveredOverlay[i] = grid.maskTarget[i] === 1 && grid.maskUncovered[i] === 0 ? 1 : 0;
    }
  };

  const edgeSwitchRatio = strategy === 'edge-flush' ? 0.90 : 0.94;

  for (let layer = 0; layer < INTERNAL_MAX_LAYERS; layer += 1) {
    if (isAborted()) {
      return emptyResult(true);
    }
    if (isStopAndApply() || isSkipToOptimize()) {
      break;
    }

    const coveredRatioSoFar = 1 - uncoveredRemaining / grid.targetPixels;
    if (uncoveredRemaining <= 0 || coveredRatioSoFar >= targetCoverage) {
      break;
    }

    // Outside-In: unlock any pre-planned outer shell candidates whose nonBlackHull is now covered by maskSafe!
    if (pendingShell.length > 0 && placed.length > 0) {
      let unlockedAny = false;
      for (let sIdx = pendingShell.length - 1; sIdx >= 0; sIdx -= 1) {
        const cand = pendingShell[sIdx];
        const score = evaluatePlacementWithMasks(
          cand.material,
          cand.pose,
          grid,
          grid.maskSafe,
          grid.maskUncovered,
          effectivePositionRange,
          0,
          true,
          grid.blackTransmittance
        );
        if (score > 0) {
          pendingShell.splice(sIdx, 1);
          placed.push({ ...cand, newBlack: score });
          const gain = applyWinnerToGrid(cand.material, cand.pose, grid);
          uncoveredRemaining = Math.max(0, uncoveredRemaining - gain);
          syncCoveredOverlay();
          lastImprovementMs = Math.round(nowMs() - startMs);
          emitProgress('cover', placed, placed, grid.targetPixels - uncoveredRemaining, coveredOverlay, true);
          unlockedAny = true;
          break;
        }
      }
      if (unlockedAny) {
        if (shouldYield) await yieldToUi();
        continue;
      }
    }

    const tailMode = coveredRatioSoFar >= 0.80;
    let winner: PlacedCandidate | null = null;

    if (stage === 'main') {
      if (shellScoreMask && pendingShell.length > 0) {
        rebuildShellScoreMask();
      }
      const runOpts: WavefrontSearchOptions = shellScoreMask && pendingShell.length > 0
        ? { ...strategySearchOpts, scoreMask: shellScoreMask }
        : strategySearchOpts;
      winner = findBestWavefrontPlacement(grid, materials, effectivePositionRange, tailMode, undefined, runOpts);
      if (!winner && !tailMode) {
        winner = findBestWavefrontPlacement(grid, materials, effectivePositionRange, true, undefined, runOpts);
      }

      const safeRadius = Math.sqrt(grid.safePixels / Math.PI) * grid.step;
      if (
        strategy === 'wavefront-lns' &&
        coveredRatioSoFar < 0.30 &&
        (safeRadius < 7 || !winner || winner.newBlack < Math.max(8, Math.floor(grid.targetPixels * 0.015)))
      ) {
        const boot = findSafeBootstrapPlacement(grid, materials, effectivePositionRange);
        if (boot && (!winner || boot.newBlack > winner.newBlack)) {
          winner = boot;
        }
      }
      if (!winner && coveredRatioSoFar < edgeSwitchRatio) {
        winner = findSafeBootstrapPlacement(grid, materials, effectivePositionRange);
      }

      if (
        !winner ||
        (coveredRatioSoFar >= edgeSwitchRatio &&
          winner.newBlack <= Math.max(2, Math.floor(grid.targetPixels * 0.002)))
      ) {
        if (layer > 0) {
          stage = 'edge';
          safePixelsAtStageLeave = grid.safePixels;
          if (!winner) {
            winner = findBestEdgeCornerPlacement(grid, cornerMaterials, effectivePositionRange);
          }
        }
      }
    }

    if (stage === 'edge' && !winner) {
      winner = findBestEdgeCornerPlacement(grid, cornerMaterials, effectivePositionRange);
      if (!winner || winner.newBlack < 256) {
        stage = 'exhaustive';
        winner = null;
        consecutiveNoSolidGain = 0;
      }
    }

    if (stage === 'exhaustive' && !winner) {
      winner = findExhaustiveCellPlacement(
        grid,
        cornerMaterials,
        effectivePositionRange,
        failedExhaustive,
        coveredRatioSoFar < 0.85
      );
    }

    if (!winner) {
      if (layer === 0) {
        warnings.push({ key: 'extra.blackAreaFill.warning.zonesDisjoint' });
      } else if (coveredRatioSoFar < targetCoverage - 0.0005) {
        phase1Saturated = true;
      }
      break;
    }

    placed.push(winner);
    const newlyCovered = applyWinnerToGrid(winner.material, winner.pose, grid);
    uncoveredRemaining = Math.max(0, uncoveredRemaining - newlyCovered);

    const nextCoveredRatio = 1 - uncoveredRemaining / grid.targetPixels;
    if (
      stage !== 'main' &&
      nextCoveredRatio < edgeSwitchRatio &&
      grid.safePixels >= safePixelsAtStageLeave + Math.max(12, Math.floor(safePixelsAtStageLeave * 0.12))
    ) {
      stage = 'main';
      consecutiveNoSolidGain = 0;
    }

    if (newlyCovered > 0 && stage === 'exhaustive') {
      const aabb = computeCandidateWorldAabb(winner.material, winner.pose);
      const gx0 = Math.max(0, Math.floor((aabb.minX - grid.originX) * grid.invStep) - 6);
      const gx1 = Math.min(grid.width - 1, Math.floor((aabb.maxX - grid.originX) * grid.invStep) + 6);
      const gy0 = Math.max(0, Math.floor((aabb.minY - grid.originY) * grid.invStep) - 6);
      const gy1 = Math.min(grid.height - 1, Math.floor((aabb.maxY - grid.originY) * grid.invStep) + 6);
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const row = gy * grid.width;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          failedExhaustive[row + gx] = 0;
        }
      }
    }

    if (newlyCovered === 0) {
      consecutiveNoSolidGain += 1;
      if (consecutiveNoSolidGain >= 20) {
        if (stage !== 'exhaustive') {
          stage = 'exhaustive';
          consecutiveNoSolidGain = 0;
        } else {
          phase1Saturated = 1 - uncoveredRemaining / grid.targetPixels < targetCoverage - 0.0005;
          break;
        }
      }
    } else {
      consecutiveNoSolidGain = 0;
    }

    syncCoveredOverlay();
    lastImprovementMs = Math.round(nowMs() - startMs);
    emitProgress(
      'cover',
      placed,
      placed,
      grid.targetPixels - uncoveredRemaining,
      coveredOverlay,
      true
    );

    if (shouldYield) {
      await yieldToUi();
    }
  }

  if (isAborted()) {
    return emptyResult(true);
  }

  if (!placed.length) {
    return emptyResult(false);
  }

  const initialAudit = verifyStackLegalityFrom(placed, 0, grid, effectivePositionRange);
  let globalBest: PlacedCandidate[] = placed.slice();
  let globalBestAudit: VerifiedStackAudit = initialAudit.legal
    ? initialAudit
    : {
        legal: true,
        coveredPixels: grid.targetPixels - uncoveredRemaining,
        outsideSpillPixels: 0,
        nonBlackLeakPixels: 0,
        composite: coveredOverlay.slice()
      };
  phase1LayerCount = globalBest.length;

  const targetCoveredPixels = Math.min(
    Math.ceil(targetCoverage * grid.targetPixels),
    globalBestAudit.coveredPixels
  );

  const optStartMs = nowMs();
  const optDeadlineMs = Number.isFinite(maxOptimizeMs) ? optStartMs + maxOptimizeMs : Infinity;
  const isOptTimeUp = () => nowMs() >= optDeadlineMs;

  // =========================================================================
  // PHASE 2A: Deterministic Reduction Passes (strict bilinear-safe).
  // =========================================================================
  const runDeterministicReduction = async (
    stack: PlacedCandidate[],
    stackAudit: VerifiedStackAudit,
    emitOnGlobalBest: boolean
  ): Promise<{ stack: PlacedCandidate[]; audit: VerifiedStackAudit }> => {
    let current = stack.slice();
    let currentAudit = stackAudit;
    let improved = true;

    const commitImprovement = (next: PlacedCandidate[], nextAudit: VerifiedStackAudit) => {
      current = next;
      currentAudit = nextAudit;
      improved = true;
      if (
        emitOnGlobalBest &&
        (current.length < globalBest.length ||
          (current.length === globalBest.length && currentAudit.coveredPixels > globalBestAudit.coveredPixels))
      ) {
        globalBest = current.slice();
        globalBestAudit = currentAudit;
        lastImprovementMs = Math.round(nowMs() - startMs);
        emitProgress(
          'optimize-deterministic',
          current,
          globalBest,
          globalBestAudit.coveredPixels,
          globalBestAudit.composite,
          true
        );
      }
    };

    while (improved && current.length > 1 && !isAborted() && !isStopAndApply() && !isOptTimeUp()) {
      improved = false;

      // Pass 1: Strict 1 -> 0 redundancy pruning (O(1) unique-coverage pre-filter).
      const { counts: uniqueCounts } = computeUniqueContributions(current, grid);
      const slackPixels = Math.max(0, currentAudit.coveredPixels - targetCoveredPixels);
      const order = Array.from({ length: current.length }, (_, idx) => idx)
        .filter((idx) => uniqueCounts[idx] <= slackPixels)
        .sort((a, b) => uniqueCounts[a] - uniqueCounts[b] || b - a);

      for (const removeIdx of order) {
        if (isAborted() || isStopAndApply() || isOptTimeUp()) break;
        if (current.length <= 1 || removeIdx >= current.length) continue;
        const trial = current.slice();
        trial.splice(removeIdx, 1);
        const audit = verifyStackLegalityFrom(trial, removeIdx, grid, effectivePositionRange);
        if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
          commitImprovement(trial, audit);
          break;
        }
        if (shouldYield && nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
          emitProgress(
            'optimize-deterministic',
            current,
            globalBest,
            globalBestAudit.coveredPixels,
            globalBestAudit.composite,
            false
          );
          await yieldToUi();
        }
      }
      if (improved || isAborted() || isStopAndApply() || isOptTimeUp()) continue;

      // Pass 2: Remove-1 + Expand-Neighbor (try up to 10 lowest-unique layers).
      const { counts: uCounts2 } = computeUniqueContributions(current, grid);
      const aabbs = current.map((c) => computeCandidateWorldAabb(c.material, c.pose));
      const expandOrder = Array.from({ length: current.length }, (_, idx) => idx)
        .sort((a, b) => uCounts2[a] - uCounts2[b])
        .slice(0, 10);

      const safeScratch = new Uint8Array(grid.width * grid.height);
      const scoreScratch = new Uint8Array(grid.width * grid.height);

      for (const removeIdx of expandOrder) {
        if (isAborted() || isStopAndApply() || isOptTimeUp() || improved) break;
        const removedSet = new Set([removeIdx]);
        const { gapMask, gapCount, gapAabb } = buildGapMaskForRemoval(current, removedSet, grid);
        if (gapCount <= 0) continue;

        const trialBase = current.slice();
        trialBase.splice(removeIdx, 1);

        // Find up to 3 closest neighboring layers whose AABB overlaps the gap.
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
          if (isAborted() || isStopAndApply() || isOptTimeUp()) break;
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
          if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
            commitImprovement(trial, audit);
            break;
          }
        }

        if (shouldYield) {
          if (nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
            emitProgress(
              'optimize-deterministic',
              current,
              globalBest,
              globalBestAudit.coveredPixels,
              globalBestAudit.composite,
              false
            );
          }
          await yieldToUi();
        }
      }
      if (improved || isAborted() || isStopAndApply() || isOptTimeUp()) continue;

      // Pass 3: Pair consolidation (2 -> 1 replacement for spatially close layers).
      const pairCandidates: Array<{ i: number; j: number; score: number }> = [];
      for (let i = 0; i < current.length; i += 1) {
        for (let j = i + 1; j < current.length; j += 1) {
          if (!aabbsOverlap(aabbs[i], aabbs[j], 10)) continue;
          pairCandidates.push({ i, j, score: uCounts2[i] + uCounts2[j] });
        }
      }
      pairCandidates.sort((a, b) => a.score - b.score);

      const maxPairs = Math.min(strategy === 'block-tiling' ? 12 : 8, pairCandidates.length);
      for (let p = 0; p < maxPairs; p += 1) {
        if (isAborted() || isStopAndApply() || isOptTimeUp() || improved) break;
        const { i, j } = pairCandidates[p];
        const removedSet = new Set([i, j]);
        const { gapMask, gapCount, gapAabb, centroidX, centroidY } = buildGapMaskForRemoval(
          current,
          removedSet,
          grid
        );
        if (gapCount <= 0) continue;

        buildSafeMaskPrefix(current, i, grid, safeScratch);
        const replacement = findSingleReplacementForGap(
          gapMask,
          gapCount,
          gapAabb,
          centroidX,
          centroidY,
          safeScratch,
          grid,
          materials,
          effectivePositionRange
        );
        if (!replacement) continue;

        const trial: PlacedCandidate[] = [];
        for (let idx = 0; idx < current.length; idx += 1) {
          if (idx === i) {
            trial.push(replacement);
          } else if (idx !== j) {
            trial.push(current[idx]);
          }
        }
        const audit = verifyStackLegalityFrom(trial, i, grid, effectivePositionRange);
        if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
          commitImprovement(trial, audit);
          break;
        }

        if (shouldYield) {
          if (nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
            emitProgress(
              'optimize-deterministic',
              current,
              globalBest,
              globalBestAudit.coveredPixels,
              globalBestAudit.composite,
              false
            );
          }
          await yieldToUi();
        }
      }
    }

    return { stack: current, audit: currentAudit };
  };

  if (!isStopAndApply() && !isAborted() && globalBest.length > 1) {
    emitProgress(
      'optimize-deterministic',
      globalBest,
      globalBest,
      globalBestAudit.coveredPixels,
      globalBestAudit.composite,
      true
    );
    const reduced = await runDeterministicReduction(globalBest, globalBestAudit, true);
    globalBest = reduced.stack;
    globalBestAudit = reduced.audit;
  }

  // =========================================================================
  // PHASE 2B: Unlimited-time continuous optimization (LNS + Randomized Restarts).
  // Runs until user clicks "Stop & Apply" or "Cancel" (or test caps reached).
  // =========================================================================
  const rng = createMulberry32((grid.targetPixels * 2654435761) ^ (globalBest.length * 97 + 1337));

  if (!isStopAndApply() && !isAborted() && globalBest.length > 1) {
    emitProgress(
      'optimize-search',
      globalBest,
      globalBest,
      globalBestAudit.coveredPixels,
      globalBestAudit.composite,
      false
    );
  }

  while (
    !isAborted() &&
    !isStopAndApply() &&
    globalBest.length > 1 &&
    trials < maxOptimizeRounds &&
    !isOptTimeUp()
  ) {
    trials += 1;

    const restartPeriod = strategy === 'wavefront-lns' ? 6 : 10;
    if (trials % restartPeriod === 0) {
      // Strategy B: Randomized Greedy Full Restart + Deterministic Compression.
      const restartGrid = buildFillGrid(targetPoly, dumpPoly);
      if (restartGrid) {
        const restartPlaced: PlacedCandidate[] = [];
        let restartUncovered = restartGrid.targetPixels;
        const restartBudget = Math.min(INTERNAL_MAX_LAYERS, globalBest.length + 12);

        for (let stepIdx = 0; stepIdx < restartBudget; stepIdx += 1) {
          if (isAborted() || isStopAndApply()) break;
          const covRatio = 1 - restartUncovered / restartGrid.targetPixels;
          if (restartUncovered <= 0 || covRatio >= targetCoverage) break;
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

        if (!isAborted() && !isStopAndApply() && restartPlaced.length > 0) {
          const audit = verifyStackLegalityFrom(restartPlaced, 0, grid, effectivePositionRange);
          if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
            const compressed = await runDeterministicReduction(restartPlaced, audit, false);
            if (
              compressed.stack.length < globalBest.length ||
              (compressed.stack.length === globalBest.length &&
                compressed.audit.coveredPixels > globalBestAudit.coveredPixels)
            ) {
              globalBest = compressed.stack;
              globalBestAudit = compressed.audit;
              lastImprovementMs = Math.round(nowMs() - startMs);
              emitProgress(
                'optimize-search',
                globalBest,
                globalBest,
                globalBestAudit.coveredPixels,
                globalBestAudit.composite,
                true
              );
            }
          }
        }
      }
    } else {
      // Strategy A: Large Neighborhood Search (Ruin k spatially close layers, recreate in <= k - 1).
      const n = globalBest.length;
      const maxK = strategy === 'wavefront-lns' ? 9 : 6;
      const k = Math.min(n, 3 + Math.floor(rng() * (maxK - 2)));
      const { counts: uCounts } = computeUniqueContributions(globalBest, grid);
      const aabbs = globalBest.map((c) => computeCandidateWorldAabb(c.material, c.pose));

      // Bias seed selection toward lower-contribution layers.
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
      // Keep surviving prefix and valid surviving suffix; any broken survivor joins ruinedSet.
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
        const entry = globalBest[i];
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
        // Build working grid initialized to surviving layers' safe, transmittance & uncovered masks.
        const total = grid.width * grid.height;
        let safeCount = 0;
        let uncoveredCount = 0;
        const maskSafe = new Uint8Array(tempSafe);
        const subSafeTrans = new Uint8Array(tempSubSafe);
        const maskUncovered = new Uint8Array(total);
        const blackTransmittance = new Float32Array(tempTrans);
        for (let i = 0; i < total; i += 1) {
          if (maskSafe[i] === 1) safeCount += 1;
          if (grid.maskTarget[i] === 1 && maskSafe[i] === 0 && blackTransmittance[i] > SOLID_TRANSMITTANCE_THRESHOLD) {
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
          if (isAborted() || isStopAndApply() || uncoveredCount <= maxAllowedUncovered) break;
          const tail = uncoveredCount < Math.max(20, grid.targetPixels * 0.12);
          const w = findBestWavefrontPlacement(workGrid, materials, effectivePositionRange, tail, rng);
          if (!w) break;
          recreated.push(w);
          const gain = applyWinnerToGrid(w.material, w.pose, workGrid);
          uncoveredCount = Math.max(0, uncoveredCount - gain);
        }

        if (
          !isAborted() &&
          !isStopAndApply() &&
          uncoveredCount <= maxAllowedUncovered &&
          recreated.length < globalBest.length
        ) {
          const audit = verifyStackLegalityFrom(recreated, 0, grid, effectivePositionRange);
          if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
            const compressed = await runDeterministicReduction(recreated, audit, false);
            if (compressed.stack.length < globalBest.length) {
              globalBest = compressed.stack;
              globalBestAudit = compressed.audit;
              lastImprovementMs = Math.round(nowMs() - startMs);
              emitProgress(
                'optimize-search',
                globalBest,
                globalBest,
                globalBestAudit.coveredPixels,
                globalBestAudit.composite,
                true
              );
            }
          }
        }
      }
    }

    if (nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
      emitProgress(
        'optimize-search',
        globalBest,
        globalBest,
        globalBestAudit.coveredPixels,
        globalBestAudit.composite,
        false
      );
    }

    if (shouldYield) {
      await yieldToUi();
    }
  }

  if (isAborted() && !isStopAndApply()) {
    return emptyResult(true);
  }

  const coveredRatio = grid.targetPixels > 0 ? globalBestAudit.coveredPixels / grid.targetPixels : 0;
  if (globalBest.length > 0 && coveredRatio < targetCoverage - 0.005) {
    warnings.push({
      key: 'extra.blackAreaFill.warning.partialCoverage',
      params: { coverage: Math.round(coveredRatio * 100) }
    });
  }

  const finalPreview = buildPreviewFrame(grid, globalBestAudit.composite);
  return {
    strategy,
    decorations: toDecorationLayers(globalBest),
    coveredRatio,
    targetPixels: grid.targetPixels,
    coveredPixels: globalBestAudit.coveredPixels,
    outsideSpillPixels: globalBestAudit.outsideSpillPixels,
    nonBlackLeakPixels: globalBestAudit.nonBlackLeakPixels,
    phase1LayerCount: phase1LayerCount ?? globalBest.length,
    phase1Saturated,
    trials,
    elapsedMs: Math.round(nowMs() - startMs),
    preview: finalPreview,
    cancelled: false,
    warnings
  };
}
