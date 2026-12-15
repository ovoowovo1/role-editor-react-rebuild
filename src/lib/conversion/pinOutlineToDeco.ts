import { ORIGINAL_DECO_MAX_SCALE } from '../../constants/editor';
import type { PinOutlineDraft } from '../../types/pinOutline';
import type { DecorationLayer, PartOption } from '../../types/role';
import { clamp, createId, round } from '../math';
import { buildEdgeBboxes, samplePinOutlineBoundary } from './pinOutlineGeometry';
import type { PinOutlineMaterialSpec } from './pinOutlineMaterials';
import { buildPerimeterSamples, sealRemainingBoundaryGaps } from './pin-outline/gapSealing';
import { fitSegmentRecursive } from './pin-outline/placement';
import { buildNormalizedSegments, maxInwardExcursion } from './pin-outline/simplify';
import {
  EDGE_CONTAINMENT_PAD,
  MIN_ADAPTIVE_SCALE,
  PRECISION_SIMPLIFY_TOL,
  type PinOutlineConversionResult,
  type PinOutlineGenerationOptions,
  type PinOutlineWarning,
  type PlacedSegmentDeco
} from './pin-outline/types';

export {
  EDGE_CONTAINMENT_PAD,
  type PinOutlineConversionResult,
  type PinOutlineGenerationOptions,
  type PinOutlineWarning
};

export function generatePinOutlineDecos(
  draft: PinOutlineDraft,
  material: PinOutlineMaterialSpec,
  option: PartOption,
  options: PinOutlineGenerationOptions
): PinOutlineConversionResult {
  if (draft.pins.length < 3) {
    throw new Error('extra.pinOutline.error.minPins');
  }

  const baseTol = PRECISION_SIMPLIFY_TOL[options.precision] ?? PRECISION_SIMPLIFY_TOL.balanced;
  const sampled = samplePinOutlineBoundary(draft, Math.min(0.4, baseTol));

  const errorEntries = Object.values(sampled.edgeErrors);
  if (errorEntries.length > 0) {
    throw new Error(errorEntries[0]);
  }
  if (!sampled.isClosed || sampled.polygon.length < 3 || sampled.signedArea < 1) {
    throw new Error('extra.pinOutline.error.degenerate');
  }

  const polygon = sampled.polygon;
  const edgeBboxes = buildEdgeBboxes(polygon);
  const maxLayers = Math.max(1, Math.min(2000, Math.floor(options.maxLayers)));
  const sPerpTarget = clamp(
    options.targetThickness / Math.max(0.1, material.borderThickness),
    MIN_ADAPTIVE_SCALE,
    ORIGINAL_DECO_MAX_SCALE
  );

  let simplifyTol = baseTol;
  let segments = buildNormalizedSegments(sampled, simplifyTol);
  const targetSegmentBudget = Math.max(draft.pins.length, Math.floor(maxLayers * 0.72));
  let budgetAdapted = false;
  for (let step = 0; step < 5 && segments.length > targetSegmentBudget; step += 1) {
    simplifyTol *= 1.8;
    segments = buildNormalizedSegments(sampled, simplifyTol);
    budgetAdapted = true;
  }

  const placed: PlacedSegmentDeco[] = [];
  const state = { truncated: false, skippedTips: 0 };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    // On concave curved segments, shift inward to the exact inward tangent at the
    // deepest point so the bar stays 100% inside the polygon at full thickness!
    const { maxIn } = seg.isCurved ? maxInwardExcursion(seg.a, seg.b, seg.densePoints) : { maxIn: 0 };
    const inwardOffset = Math.max(0, maxIn) + EDGE_CONTAINMENT_PAD;

    fitSegmentRecursive(
      seg.a,
      seg.b,
      inwardOffset,
      sPerpTarget,
      seg.isCurved,
      material,
      polygon,
      edgeBboxes,
      placed,
      maxLayers,
      0,
      state
    );
    if (state.truncated) break;
  }

  // Seal any remaining corner/curve gaps so the outer black border is continuous.
  const perimeterSamples = buildPerimeterSamples(polygon, 0.5);
  const coveredRatio = sealRemainingBoundaryGaps(
    perimeterSamples,
    placed,
    sPerpTarget,
    material,
    polygon,
    edgeBboxes,
    maxLayers
  );

  const decorations: DecorationLayer[] = placed.map((item, idx) => ({
    id: createId('deco'),
    code: option.code,
    assetId: option.id,
    name: `Pin Outline ${String(idx + 1).padStart(3, '0')}`,
    x: item.x,
    y: item.y,
    scaleX: item.scaleX,
    scaleY: item.scaleY,
    rotation: item.rotation,
    visible: true,
    opacity: 1
  }));

  const warnings: PinOutlineWarning[] = [];
  if (sampled.hasSelfIntersection) {
    warnings.push({ key: 'extra.pinOutline.warn.selfIntersection' });
  }
  if (sampled.endpointShiftedEdgeIds.length > 0) {
    warnings.push({ key: 'extra.pinOutline.warn.endpointShifted' });
  }
  if (budgetAdapted) {
    warnings.push({ key: 'extra.pinOutline.warn.budgetAdapted', params: { maxLayers } });
  }
  if (state.truncated) {
    warnings.push({ key: 'extra.pinOutline.warn.truncated', params: { maxLayers } });
  }
  if (state.skippedTips > 0 && coveredRatio < 0.985) {
    warnings.push({ key: 'extra.pinOutline.warn.skippedTips' });
  }
  if (!decorations.length) {
    warnings.push({ key: 'extra.pinOutline.warn.empty' });
  }

  return {
    decorations,
    materialCode: option.code,
    perimeter: round(sampled.perimeter, 2),
    coveredRatio: clamp(coveredRatio, 0, 1),
    truncated: state.truncated,
    warnings
  };
}
