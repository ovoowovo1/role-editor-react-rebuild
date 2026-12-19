import { visibleGaps } from './black-area-fill/visibleGaps';
import { DEFAULT_POSITION_RANGE, MAX_POSITION_RANGE } from '../../constants/editor';
import {
  DEFAULT_BLACK_AREA_FILL_OPTIONS,
  getDumpDrafts,
  type BlackAreaFillDraft,
  type BlackAreaFillStrategyId
} from '../../types/blackAreaFill';
import type { DecorationLayer, PartOption } from '../../types/role';
import { clamp, createId, round } from '../math';
import { validateDumpInsideTarget } from './blackAreaFillGeometry';
import {
  analyzeBlackFillMaterials,
  type BlackFillMaterial,
  type DecodedAtlasRgba
} from './blackAreaFillMaterials';
import {
  createEmptyFillResult,
  emitFillProgress,
  runCoverPhase,
  type BlackAreaFillRunContext
} from './black-area-fill/coverPhase';
import {
  buildPreviewFrame,
  verifyStackLegalityFrom
} from './black-area-fill/evaluationAndRaster';
import {
  buildFillGrid,
  compareBlackAreaFillCandidates,
  normalizeRotationDegrees,
  nowMs
} from './black-area-fill/gridAndGeometry';
import {
  runContinuousOptimizePhase,
  runDeterministicReduction,
  type BestSolutionState
} from './black-area-fill/optimizePhase';
import {
  UNIFIED_CONFIG,
  type BlackAreaFillProgress,
  type BlackAreaFillResult,
  type BlackAreaFillWarning,
  type GenerateBlackAreaFillRunOptions,
  type PlacedCandidate
} from './black-area-fill/types';
import { extractDominantEdgeAngles } from './black-area-fill/wavefrontSearch';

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

function selectStrategyMaterials(
  strategy: BlackAreaFillStrategyId,
  fullMaterials: BlackFillMaterial[]
): BlackFillMaterial[] {
  if (strategy !== 'block-tiling') return fullMaterials;
  const byBlock = [...fullMaterials]
    .sort((a, b) => b.blackCount * b.blackRatio * b.blackRatio - a.blackCount * a.blackRatio * a.blackRatio)
    .slice(0, 4);
  const byRatio = [...fullMaterials]
    .sort((a, b) => b.blackRatio - a.blackRatio)
    .slice(0, 4);
  const seenIds = new Set<string>();
  const selected: BlackFillMaterial[] = [];
  for (const item of [...fullMaterials.slice(0, 2), ...byRatio, ...byBlock]) {
    if (seenIds.has(item.option.id)) continue;
    seenIds.add(item.option.id);
    selected.push(item);
    if (selected.length >= 7) break;
  }
  return selected;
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
    Number.isFinite(options.targetCoverage) ? options.targetCoverage : DEFAULT_BLACK_AREA_FILL_OPTIONS.targetCoverage,
    0.5,
    1.0
  );
  const positionRange = options.positionRange && options.positionRange > 0
    ? options.positionRange
    : DEFAULT_POSITION_RANGE;
  const maxOptimizeMs = options.maxOptimizeMs ?? Infinity;

  const emptyResult = (cancelled = false): BlackAreaFillResult => ({
    strategy,
    decorations: [],
    coveredRatio: 0,
    visibleGaps: 0,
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

  const dumpDrafts = getDumpDrafts(draft);
  const containment = validateDumpInsideTarget(draft.target, dumpDrafts[0], 0.5);
  if (!containment.targetClosed || !containment.dumpClosed) {
    return emptyResult(false);
  }
  if (!containment.isContained) {
    warnings.push({ key: 'extra.blackAreaFill.warning.dumpOutsideTarget' });
    return emptyResult(false);
  }

  const targetPoly = containment.targetPolygon;
  const dumpPoly = validateDumpInsideTarget(dumpDrafts[0], dumpDrafts[0], 0.5).targetPolygon;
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
  const fullMaterials = analyzeBlackFillMaterials(decoOptions, atlas, options.blackThreshold, poolSize);
  if (!fullMaterials.length) {
    warnings.push({ key: 'extra.blackAreaFill.warning.noMaterials' });
    return emptyResult(false);
  }

  const grid = buildFillGrid(targetPoly, dumpPoly);
  if (!grid) {
    return emptyResult(false);
  }

  const ctx: BlackAreaFillRunContext = {
    startMs,
    strategy,
    targetCoverage,
    effectivePositionRange,
    preferredLayerCount: options.preferredLayerCount !== undefined && Number.isFinite(options.preferredLayerCount)
      ? Math.max(1, Math.round(options.preferredLayerCount))
      : DEFAULT_BLACK_AREA_FILL_OPTIONS.preferredLayerCount,
    shouldYield: options.asyncYield !== false,
    maxOptimizeRounds: options.maxOptimizeRounds ?? Infinity,
    optDeadlineMs: Infinity,
    grid,
    targetPoly,
    dumpPoly,
    materials: selectStrategyMaterials(strategy, fullMaterials),
    cornerMaterials: fullMaterials.slice(0, Math.min(12, fullMaterials.length)),
    dominantEdgeAngles: extractDominantEdgeAngles(targetPoly, 4),
    warnings,
    toDecorationLayers,
    isAborted: () => Boolean(options.signal?.aborted),
    isStopAndApply: () => Boolean(options.shouldStopAndApply?.()),
    isSkipToOptimize: () => Boolean(options.shouldSkipToOptimize?.()),
    onProgress: options.onProgress,
    phase1LayerCount: null,
    phase1Saturated: false,
    trials: 0,
    lastImprovementMs: 0,
    lastHeartbeatAt: startMs
  };

  const coverResult = await runCoverPhase(ctx);
  if (coverResult.aborted) {
    return createEmptyFillResult(ctx, true);
  }
  if (!coverResult.placed.length) {
    return createEmptyFillResult(ctx, false);
  }

  const initialAudit = verifyStackLegalityFrom(coverResult.placed, 0, grid, effectivePositionRange);
  if (!initialAudit.legal) {
    warnings.push({ key: 'extra.blackAreaFill.warning.invalidStack' });
    return createEmptyFillResult(ctx, false);
  }
  const best: BestSolutionState = { stack: coverResult.placed.slice(), audit: initialAudit };
  ctx.phase1LayerCount = best.stack.length;

  const targetCoveredPixels = Math.min(
    Math.ceil(targetCoverage * grid.targetPixels),
    best.audit.coveredPixels
  );
  const optStartMs = nowMs();
  ctx.optDeadlineMs = Number.isFinite(maxOptimizeMs) ? optStartMs + maxOptimizeMs : Infinity;

  if (!ctx.isStopAndApply() && !ctx.isAborted() && best.stack.length > 1) {
    emitFillProgress(ctx, 'optimize-deterministic', best.stack, best.stack, best.audit.coveredPixels, best.audit.composite, true);
    const reduced = await runDeterministicReduction(ctx, best.stack, best.audit, targetCoveredPixels, best, true);
    best.stack = reduced.stack;
    best.audit = reduced.audit;
  }

  await runContinuousOptimizePhase(ctx, targetCoveredPixels, best);

  if (ctx.isAborted() && !ctx.isStopAndApply()) {
    return createEmptyFillResult(ctx, true);
  }

  const coveredRatio = grid.targetPixels > 0 ? best.audit.coveredPixels / grid.targetPixels : 0;
  if (best.stack.length > 0 && best.audit.coveredPixels < Math.ceil(targetCoverage * grid.targetPixels)) {
    warnings.push({
      key: 'extra.blackAreaFill.warning.partialCoverage',
      params: { coverage: Math.floor(coveredRatio * 1000) / 10 }
    });
  }

  return {
    strategy,
    decorations: toDecorationLayers(best.stack),
    coveredRatio,
    visibleGaps: visibleGaps(grid, best.audit.composite).length,
    targetPixels: grid.targetPixels,
    coveredPixels: best.audit.coveredPixels,
    outsideSpillPixels: best.audit.outsideSpillPixels,
    nonBlackLeakPixels: best.audit.nonBlackLeakPixels,
    phase1LayerCount: ctx.phase1LayerCount ?? best.stack.length,
    phase1Saturated: ctx.phase1Saturated,
    trials: ctx.trials,
    elapsedMs: Math.round(nowMs() - startMs),
    preview: buildPreviewFrame(grid, best.audit.composite),
    cancelled: false,
    warnings
  };
}
