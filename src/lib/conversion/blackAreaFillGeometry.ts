import type { PinOutlineDraft } from '../../types/pinOutline';
import {
  distancePointToSegmentSquared,
  pointInPolygon,
  samplePinOutlineBoundary,
  type SampledPinBoundary,
  type Vec2
} from './pinOutlineGeometry';

export interface DumpContainmentResult {
  targetClosed: boolean;
  dumpClosed: boolean;
  isContained: boolean;
  outOfBoundsPinIds: ReadonlySet<string>;
  outOfBoundsEdgePinIds: ReadonlySet<string>;
  targetPolygon: readonly Vec2[];
  targetEdgeErrors: Readonly<Record<string, string>>;
  dumpEdgeErrors: Readonly<Record<string, string>>;
}

function validateSampledDumpInsideTarget(
  targetSampled: SampledPinBoundary,
  dumpDraft: PinOutlineDraft,
  dumpSampled: SampledPinBoundary
): DumpContainmentResult {
  const targetClosed = targetSampled.isClosed && targetSampled.polygon.length >= 3;
  const dumpClosed = dumpSampled.isClosed && dumpSampled.polygon.length >= 3;
  const targetPolygon = targetClosed ? targetSampled.polygon : [];

  const outOfBoundsPinIds = new Set<string>();
  const outOfBoundsEdgePinIds = new Set<string>();

  if (!targetClosed) {
    for (const pin of dumpDraft.pins) {
      outOfBoundsPinIds.add(pin.id);
    }
    return {
      targetClosed,
      dumpClosed,
      isContained: false,
      outOfBoundsPinIds,
      outOfBoundsEdgePinIds,
      targetPolygon,
      targetEdgeErrors: targetSampled.edgeErrors,
      dumpEdgeErrors: dumpSampled.edgeErrors
    };
  }

  for (const pin of dumpDraft.pins) {
    if (!pointInPolygon(pin.x, pin.y, targetPolygon)) {
      outOfBoundsPinIds.add(pin.id);
    }
  }

  for (const edge of dumpSampled.edges) {
    for (let i = 0; i < edge.points.length; i += 1) {
      const pt = edge.points[i];
      if (!pointInPolygon(pt.x, pt.y, targetPolygon)) {
        outOfBoundsEdgePinIds.add(edge.pinId);
        break;
      }
    }
  }

  const hasEdgeErrors =
    Object.keys(targetSampled.edgeErrors).length > 0 ||
    Object.keys(dumpSampled.edgeErrors).length > 0;

  const isContained =
    dumpClosed &&
    !hasEdgeErrors &&
    outOfBoundsPinIds.size === 0 &&
    outOfBoundsEdgePinIds.size === 0;

  return {
    targetClosed,
    dumpClosed,
    isContained,
    outOfBoundsPinIds,
    outOfBoundsEdgePinIds,
    targetPolygon,
    targetEdgeErrors: targetSampled.edgeErrors,
    dumpEdgeErrors: dumpSampled.edgeErrors
  };
}

/**
 * Validates that every pin and sampled edge point of the orange dump polygon
 * lies strictly inside the closed blue target polygon.
 */
export function validateDumpInsideTarget(
  targetDraft: PinOutlineDraft,
  dumpDraft: PinOutlineDraft,
  sampleStep = 0.6
): DumpContainmentResult {
  const targetSampled = samplePinOutlineBoundary(targetDraft, sampleStep);
  const dumpSampled = samplePinOutlineBoundary(dumpDraft, sampleStep);
  return validateSampledDumpInsideTarget(targetSampled, dumpDraft, dumpSampled);
}

export interface MultiDumpContainmentResult {
  targetClosed: boolean;
  hasClosedDump: boolean;
  hasUnclosedNonEmptyDump: boolean;
  hasOutOfBoundsDump: boolean;
  isContained: boolean;
  dumpResults: DumpContainmentResult[];
  closedDumpPolygons: Vec2[][];
  targetPolygon: readonly Vec2[];
  targetEdgeErrors: Readonly<Record<string, string>>;
}

/**
 * Validates multiple non-black/non-white dump polygons against the closed blue
 * target polygon. Overlapping dump polygons are allowed (unioned at raster time).
 * Empty extra dump drafts (0 pins) are ignored as long as at least one dump
 * polygon is closed and valid.
 */
export function validateDumpsInsideTarget(
  targetDraft: PinOutlineDraft,
  dumpDrafts: readonly PinOutlineDraft[],
  sampleStep = 0.6
): MultiDumpContainmentResult {
  const effectiveDumps = dumpDrafts.length > 0 ? dumpDrafts : [{ pins: [], edgesByPinId: {}, selectedPinId: null, selectedEdgePinId: null }];
  const targetSampled = samplePinOutlineBoundary(targetDraft, sampleStep);
  const targetClosed = targetSampled.isClosed && targetSampled.polygon.length >= 3;
  const targetPolygon = targetClosed ? targetSampled.polygon : [];
  const dumpResults: DumpContainmentResult[] = [];
  const closedDumpPolygons: Vec2[][] = [];

  let hasUnclosedNonEmptyDump = false;
  let hasOutOfBoundsDump = false;
  let hasDumpEdgeErrors = false;

  for (const dumpDraft of effectiveDumps) {
    const dumpSampled = samplePinOutlineBoundary(dumpDraft, sampleStep);
    const res = validateSampledDumpInsideTarget(targetSampled, dumpDraft, dumpSampled);
    dumpResults.push(res);
    if (dumpDraft.pins.length === 0) continue;
    if (!res.dumpClosed) {
      hasUnclosedNonEmptyDump = true;
    } else {
      closedDumpPolygons.push(dumpSampled.polygon);
    }
    if (res.outOfBoundsPinIds.size > 0 || res.outOfBoundsEdgePinIds.size > 0) {
      hasOutOfBoundsDump = true;
    }
    if (Object.keys(res.dumpEdgeErrors).length > 0) {
      hasDumpEdgeErrors = true;
    }
  }

  const hasClosedDump = closedDumpPolygons.length > 0;
  const hasTargetEdgeErrors = Object.keys(targetSampled.edgeErrors).length > 0;
  const isContained =
    targetClosed &&
    hasClosedDump &&
    !hasUnclosedNonEmptyDump &&
    !hasOutOfBoundsDump &&
    !hasTargetEdgeErrors &&
    !hasDumpEdgeErrors;

  return {
    targetClosed,
    hasClosedDump,
    hasUnclosedNonEmptyDump,
    hasOutOfBoundsDump,
    isContained,
    dumpResults,
    closedDumpPolygons,
    targetPolygon,
    targetEdgeErrors: targetSampled.edgeErrors
  };
}

/**
 * Clamps a point to stay inside `polygon`, snapping exterior points onto the
 * nearest boundary edge slightly inset inward.
 */
export function clampPointInsidePolygon(
  x: number,
  y: number,
  polygon: readonly Vec2[],
  inset = 0.25
): Vec2 {
  if (polygon.length < 3 || pointInPolygon(x, y, polygon)) {
    return { x, y };
  }

  let bestDistSq = Infinity;
  let bestX = polygon[0].x;
  let bestY = polygon[0].y;
  let bestEdgeDx = 1;
  let bestEdgeDy = 0;

  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const res = distancePointToSegmentSquared(x, y, a.x, a.y, b.x, b.y);
    if (res.distSq < bestDistSq) {
      bestDistSq = res.distSq;
      bestX = res.projX;
      bestY = res.projY;
      bestEdgeDx = b.x - a.x;
      bestEdgeDy = b.y - a.y;
    }
  }

  const edgeLen = Math.hypot(bestEdgeDx, bestEdgeDy);
  if (edgeLen > 1e-6) {
    const nx = -bestEdgeDy / edgeLen;
    const ny = bestEdgeDx / edgeLen;
    const step = Math.max(0.05, inset);
    const candA = { x: bestX + nx * step, y: bestY + ny * step };
    if (pointInPolygon(candA.x, candA.y, polygon)) return candA;
    const candB = { x: bestX - nx * step, y: bestY - ny * step };
    if (pointInPolygon(candB.x, candB.y, polygon)) return candB;
  }

  // Fallback for sharp reflex/convex vertex corners: nudge slightly toward polygon centroid.
  let cx = 0;
  let cy = 0;
  for (const p of polygon) {
    cx += p.x;
    cy += p.y;
  }
  cx /= n;
  cy /= n;
  for (const t of [0.01, 0.04, 0.1, 0.25]) {
    const candidate = { x: bestX + (cx - bestX) * t, y: bestY + (cy - bestY) * t };
    if (pointInPolygon(candidate.x, candidate.y, polygon)) return candidate;
  }

  return { x: bestX, y: bestY };
}
