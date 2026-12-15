import { PIXEL_NON_BLACK, type BlackFillMaterial } from '../blackAreaFillMaterials';
import {
  buildOuterShellCandidates,
  findBestEdgeCornerPlacement,
  findExhaustiveCellPlacement,
  findSafeBootstrapPlacement
} from './bootstrapAndGapSearch';
import {
  applyWinnerToGrid,
  buildPreviewFrame,
  evaluatePlacementWithMasks
} from './evaluationAndRaster';
import {
  computeCandidateWorldAabb,
  nowMs,
  yieldToUi
} from './gridAndGeometry';
import {
  INTERNAL_MAX_LAYERS,
  type BlackAreaFillProgress,
  type BlackAreaFillResult,
  type BlackAreaFillWarning,
  type FillGrid,
  type PlacedCandidate
} from './types';
import {
  findBestWavefrontPlacement,
  type WavefrontSearchOptions
} from './wavefrontSearch';
import type { BlackAreaFillPhase, BlackAreaFillStrategyId } from '../../../types/blackAreaFill';
import type { DecorationLayer } from '../../../types/role';

export interface BlackAreaFillRunContext {
  startMs: number;
  strategy: BlackAreaFillStrategyId;
  targetCoverage: number;
  effectivePositionRange: number;
  shouldYield: boolean;
  maxOptimizeRounds: number;
  optDeadlineMs: number;
  grid: FillGrid;
  targetPoly: readonly { x: number; y: number }[];
  dumpPoly: readonly { x: number; y: number }[];
  materials: BlackFillMaterial[];
  cornerMaterials: BlackFillMaterial[];
  dominantEdgeAngles: number[];
  warnings: BlackAreaFillWarning[];
  toDecorationLayers: (placed: readonly PlacedCandidate[]) => DecorationLayer[];
  isAborted: () => boolean;
  isStopAndApply: () => boolean;
  isSkipToOptimize: () => boolean;
  onProgress?: (progress: BlackAreaFillProgress) => void;
  phase1LayerCount: number | null;
  phase1Saturated: boolean;
  trials: number;
  lastImprovementMs: number;
  lastHeartbeatAt: number;
}

export function createEmptyFillResult(ctx: BlackAreaFillRunContext, cancelled = false): BlackAreaFillResult {
  return {
    strategy: ctx.strategy,
    decorations: [],
    coveredRatio: 0,
    targetPixels: 0,
    coveredPixels: 0,
    outsideSpillPixels: 0,
    nonBlackLeakPixels: 0,
    phase1LayerCount: 0,
    phase1Saturated: false,
    trials: 0,
    elapsedMs: Math.round(nowMs() - ctx.startMs),
    preview: null,
    cancelled,
    warnings: ctx.warnings
  };
}

export function emitFillProgress(
  ctx: BlackAreaFillRunContext,
  phase: BlackAreaFillPhase,
  currentStack: readonly PlacedCandidate[],
  bestStack: readonly PlacedCandidate[],
  coveredPixels: number,
  composite: Uint8Array,
  includeVisuals: boolean
): void {
  if (!ctx.onProgress) return;
  const now = nowMs();
  ctx.lastHeartbeatAt = now;
  ctx.onProgress({
    strategy: ctx.strategy,
    phase,
    layerCount: currentStack.length,
    phase1LayerCount: ctx.phase1LayerCount,
    phase1Saturated: ctx.phase1Saturated,
    bestLayerCount: bestStack.length,
    coveredRatio: ctx.grid.targetPixels > 0 ? coveredPixels / ctx.grid.targetPixels : 0,
    targetCoverage: ctx.targetCoverage,
    outsideSpillPixels: 0,
    nonBlackLeakPixels: 0,
    elapsedMs: Math.round(now - ctx.startMs),
    trials: ctx.trials,
    lastImprovementMs: ctx.lastImprovementMs,
    ...(includeVisuals
      ? {
          decorations: ctx.toDecorationLayers(bestStack),
          preview: buildPreviewFrame(ctx.grid, composite)
        }
      : {})
  });
}

function rebuildShellScoreMask(
  grid: FillGrid,
  pendingShell: readonly PlacedCandidate[],
  shellScoreMask: Uint8Array
): void {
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
}

export async function runCoverPhase(ctx: BlackAreaFillRunContext): Promise<{
  aborted: boolean;
  placed: PlacedCandidate[];
  uncoveredRemaining: number;
  coveredOverlay: Uint8Array;
}> {
  const { grid, strategy, materials, cornerMaterials, effectivePositionRange, dominantEdgeAngles } = ctx;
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

  const syncCoveredOverlay = () => {
    const total = grid.width * grid.height;
    for (let i = 0; i < total; i += 1) {
      coveredOverlay[i] = grid.maskTarget[i] === 1 && grid.maskUncovered[i] === 0 ? 1 : 0;
    }
  };

  const edgeSwitchRatio = strategy === 'edge-flush' ? 0.90 : 0.94;

  for (let layer = 0; layer < INTERNAL_MAX_LAYERS; layer += 1) {
    if (ctx.isAborted()) {
      return { aborted: true, placed, uncoveredRemaining, coveredOverlay };
    }
    if (ctx.isStopAndApply() || ctx.isSkipToOptimize()) {
      break;
    }

    const coveredRatioSoFar = 1 - uncoveredRemaining / grid.targetPixels;
    if (uncoveredRemaining <= 0 || coveredRatioSoFar >= ctx.targetCoverage) {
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
          ctx.lastImprovementMs = Math.round(nowMs() - ctx.startMs);
          emitFillProgress(ctx, 'cover', placed, placed, grid.targetPixels - uncoveredRemaining, coveredOverlay, true);
          unlockedAny = true;
          break;
        }
      }
      if (unlockedAny) {
        if (ctx.shouldYield) await yieldToUi();
        continue;
      }
    }

    const tailMode = coveredRatioSoFar >= 0.80;
    let winner: PlacedCandidate | null = null;

    if (stage === 'main') {
      if (shellScoreMask && pendingShell.length > 0) {
        rebuildShellScoreMask(grid, pendingShell, shellScoreMask);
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
        ctx.warnings.push({ key: 'extra.blackAreaFill.warning.zonesDisjoint' });
      } else if (coveredRatioSoFar < ctx.targetCoverage - 0.0005) {
        ctx.phase1Saturated = true;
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
          ctx.phase1Saturated = 1 - uncoveredRemaining / grid.targetPixels < ctx.targetCoverage - 0.0005;
          break;
        }
      }
    } else {
      consecutiveNoSolidGain = 0;
    }

    syncCoveredOverlay();
    ctx.lastImprovementMs = Math.round(nowMs() - ctx.startMs);
    emitFillProgress(
      ctx,
      'cover',
      placed,
      placed,
      grid.targetPixels - uncoveredRemaining,
      coveredOverlay,
      true
    );

    if (ctx.shouldYield) {
      await yieldToUi();
    }
  }

  return { aborted: false, placed, uncoveredRemaining, coveredOverlay };
}
