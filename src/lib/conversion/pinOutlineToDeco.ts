import {
  ORIGINAL_DECO_MAX_RATIO,
  ORIGINAL_DECO_MAX_SCALE,
  ORIGINAL_DECO_MIN_RATIO,
  ORIGINAL_DECO_MIN_SCALE
} from '../../constants/editor';
import type { PinOutlineDraft, PinOutlinePrecision } from '../../types/pinOutline';
import type { DecorationLayer, PartOption } from '../../types/role';
import { clamp, createId, round } from '../math';
import {
  buildEdgeBboxes,
  distancePointToSegmentSquared,
  isConvexHullStrictlyInsidePolygon,
  samplePinOutlineBoundary,
  transformLocalHull,
  type EdgeBbox,
  type SampledPinBoundary,
  type Vec2
} from './pinOutlineGeometry';
import type { PinOutlineMaterialSpec } from './pinOutlineMaterials';

export const EDGE_CONTAINMENT_PAD = 0.08;
const HULL_SAFETY_PAD = 0.06;
const MIN_ADAPTIVE_SCALE = Math.max(ORIGINAL_DECO_MIN_SCALE, 0.04);
const HEALTHY_SY_FLOOR_RATIO = 0.65;

const PRECISION_SIMPLIFY_TOL: Record<PinOutlinePrecision, number> = {
  coarse: 0.75,
  balanced: 0.38,
  fine: 0.18
};

export interface PinOutlineGenerationOptions {
  targetThickness: number;
  precision: PinOutlinePrecision;
  maxLayers: number;
}

export interface PinOutlineWarning {
  key: string;
  params?: Record<string, string | number>;
}

export interface PinOutlineConversionResult {
  decorations: DecorationLayer[];
  materialCode: string;
  perimeter: number;
  coveredRatio: number;
  truncated: boolean;
  warnings: PinOutlineWarning[];
}

interface BoundarySegment {
  a: Vec2;
  b: Vec2;
  isCurved: boolean;
  /** Dense sampled points along the actual boundary between a and b (for concave sagitta measurement). */
  densePoints: readonly Vec2[];
}

interface PlacedSegmentDeco {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  /** Exact world-space endpoints of the placed material's dead-flat black outer edge. */
  flatA: Vec2;
  flatB: Vec2;
  /** Effective perpendicular black border thickness in local units. */
  blackThickness: number;
}

function normalizeRotationDegrees(radians: number): number {
  const deg = (radians * 180) / Math.PI;
  return round(((deg % 360) + 360) % 360, 3);
}

function lerpPoint(a: Vec2, b: Vec2, t: number): Vec2 {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t
  };
}

/**
 * Douglas-Peucker returning kept indices so each simplified chord retains its
 * exact slice of dense curve points for concave inward-excursion checks.
 */
function simplifyIndicesDouglasPeucker(points: readonly Vec2[], tolerance: number): number[] {
  const n = points.length;
  if (n <= 2) return n === 2 ? [0, 1] : [0];
  const tolSq = Math.max(0, tolerance) ** 2;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    const a = points[start];
    const b = points[end];
    let maxDistSq = -1;
    let farthest = -1;
    for (let i = start + 1; i < end; i += 1) {
      const { distSq } = distancePointToSegmentSquared(points[i].x, points[i].y, a.x, a.y, b.x, b.y);
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        farthest = i;
      }
    }
    if (maxDistSq > tolSq && farthest > start && farthest < end) {
      keep[farthest] = 1;
      stack.push([start, farthest], [farthest, end]);
    }
  }

  const indices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (keep[i]) indices.push(i);
  }
  return indices;
}

function maxInwardExcursion(a: Vec2, b: Vec2, densePoints: readonly Vec2[]): { maxIn: number; deepestIdx: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6 || densePoints.length <= 2) return { maxIn: 0, deepestIdx: -1 };
  const nx = -dy / len;
  const ny = dx / len;
  let maxIn = 0;
  let deepestIdx = -1;
  for (let i = 1; i < densePoints.length - 1; i += 1) {
    const q = densePoints[i];
    const projIn = (q.x - a.x) * nx + (q.y - a.y) * ny;
    if (projIn > maxIn) {
      maxIn = projIn;
      deepestIdx = i;
    }
  }
  return { maxIn, deepestIdx };
}

function buildNormalizedSegments(
  sampled: SampledPinBoundary,
  simplifyTol: number
): BoundarySegment[] {
  const rawSegments: BoundarySegment[] = [];
  for (const edge of sampled.edges) {
    if (edge.points.length < 2) continue;
    const isCurved = edge.mode !== 'line';
    if (!isCurved) {
      const a = edge.points[0];
      const b = edge.points[edge.points.length - 1];
      if (Math.hypot(b.x - a.x, b.y - a.y) > 1e-3) {
        rawSegments.push({ a, b, isCurved: false, densePoints: [a, b] });
      }
      continue;
    }
    const kept = simplifyIndicesDouglasPeucker(edge.points, simplifyTol);
    for (let i = 0; i < kept.length - 1; i += 1) {
      const i0 = kept[i];
      const i1 = kept[i + 1];
      const a = edge.points[i0];
      const b = edge.points[i1];
      if (Math.hypot(b.x - a.x, b.y - a.y) > 1e-3) {
        rawSegments.push({
          a,
          b,
          isCurved: true,
          densePoints: edge.points.slice(i0, i1 + 1)
        });
      }
    }
  }

  if (sampled.wasReversed) {
    rawSegments.reverse();
    for (let i = 0; i < rawSegments.length; i += 1) {
      const seg = rawSegments[i];
      rawSegments[i] = {
        a: seg.b,
        b: seg.a,
        isCurved: seg.isCurved,
        densePoints: seg.densePoints.slice().reverse()
      };
    }
  }

  // Refine concave curved segments whose inward sagitta exceeds tightenTol so
  // inward-tangent bars hug concave curves closely without visible chord gaps.
  const concaveSagittaTol = Math.min(0.22, Math.max(0.14, simplifyTol * 0.65));
  const refined: BoundarySegment[] = [];
  const queue = rawSegments.slice();
  let guard = 0;
  while (queue.length > 0 && guard < 2000) {
    guard += 1;
    const seg = queue.shift()!;
    if (seg.isCurved && seg.densePoints.length >= 4) {
      const { maxIn, deepestIdx } = maxInwardExcursion(seg.a, seg.b, seg.densePoints);
      if (maxIn > concaveSagittaTol && deepestIdx > 0 && deepestIdx < seg.densePoints.length - 1) {
        const mid = seg.densePoints[deepestIdx];
        const left: BoundarySegment = {
          a: seg.a,
          b: mid,
          isCurved: true,
          densePoints: seg.densePoints.slice(0, deepestIdx + 1)
        };
        const right: BoundarySegment = {
          a: mid,
          b: seg.b,
          isCurved: true,
          densePoints: seg.densePoints.slice(deepestIdx)
        };
        queue.unshift(left, right);
        continue;
      }
    }
    refined.push(seg);
  }
  return refined;
}

function tryPlaceFlatEdgeOnSegment(
  p0: Vec2,
  p1: Vec2,
  sPerpRequested: number,
  inwardOffset: number,
  useTotalSpan: boolean,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[]
): PlacedSegmentDeco | null {
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const segLen = Math.hypot(dx, dy);
  if (segLen < 0.15) return null;

  const refLen = useTotalSpan ? material.totalSpan : material.flatLength;
  const sAlongRaw = clamp(segLen / refLen, ORIGINAL_DECO_MIN_SCALE, ORIGINAL_DECO_MAX_SCALE);
  const sAlong = round(sAlongRaw, 4);

  // Enforce exact scale & ratio bounds for both edgeAxis = 'x' and edgeAxis = 'y'.
  let scaleX: number;
  let scaleY: number;
  let sPerp: number;

  if (material.edgeAxis === 'x') {
    scaleX = sAlong;
    const minSy = Math.ceil(scaleX * ORIGINAL_DECO_MIN_RATIO * 10000) / 10000;
    const maxSy = Math.floor(scaleX * ORIGINAL_DECO_MAX_RATIO * 10000) / 10000;
    scaleY = round(
      clamp(sPerpRequested, Math.max(ORIGINAL_DECO_MIN_SCALE, minSy), Math.min(ORIGINAL_DECO_MAX_SCALE, maxSy)),
      4
    );
    sPerp = scaleY;
  } else {
    scaleY = sAlong;
    // ratio = scaleY / scaleX in [MIN_RATIO, MAX_RATIO] => scaleX in [scaleY / MAX_RATIO, scaleY / MIN_RATIO]
    const minSx = Math.ceil((scaleY / ORIGINAL_DECO_MAX_RATIO) * 10000) / 10000;
    const maxSx = Math.floor((scaleY / ORIGINAL_DECO_MIN_RATIO) * 10000) / 10000;
    scaleX = round(
      clamp(sPerpRequested, Math.max(ORIGINAL_DECO_MIN_SCALE, minSx), Math.min(ORIGINAL_DECO_MAX_SCALE, maxSx)),
      4
    );
    sPerp = scaleX;
  }

  const ratio = scaleY / scaleX;
  if (
    scaleX < ORIGINAL_DECO_MIN_SCALE ||
    scaleX > ORIGINAL_DECO_MAX_SCALE ||
    scaleY < ORIGINAL_DECO_MIN_SCALE ||
    scaleY > ORIGINAL_DECO_MAX_SCALE ||
    ratio < ORIGINAL_DECO_MIN_RATIO - 1e-6 ||
    ratio > ORIGINAL_DECO_MAX_RATIO + 1e-6
  ) {
    return null;
  }

  const tx = dx / segLen;
  const ty = dy / segLen;
  const nx = -ty;
  const ny = tx;

  const alpha = Math.atan2(ty, tx);
  const sAx = material.flatA.x * scaleX;
  const sAy = material.flatA.y * scaleY;
  const sBx = material.flatB.x * scaleX;
  const sBy = material.flatB.y * scaleY;
  const localEdgeAngle = Math.atan2(sBy - sAy, sBx - sAx);
  const theta = alpha - localEdgeAngle;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  const midX = (p0.x + p1.x) * 0.5;
  const midY = (p0.y + p1.y) * 0.5;
  let localRefX = (sAx + sBx) * 0.5;
  let localRefY = (sAy + sBy) * 0.5;
  if (useTotalSpan) {
    const spanMid = (material.spanStart + material.spanEnd) * 0.5;
    if (material.edgeAxis === 'x' && Math.abs(material.flatB.x - material.flatA.x) > 1e-6) {
      const tSpan = (spanMid - material.flatA.x) / (material.flatB.x - material.flatA.x);
      localRefX = (material.flatA.x + (material.flatB.x - material.flatA.x) * tSpan) * scaleX;
      localRefY = (material.flatA.y + (material.flatB.y - material.flatA.y) * tSpan) * scaleY;
    } else if (material.edgeAxis === 'y' && Math.abs(material.flatB.y - material.flatA.y) > 1e-6) {
      const tSpan = (spanMid - material.flatA.y) / (material.flatB.y - material.flatA.y);
      localRefX = (material.flatA.x + (material.flatB.x - material.flatA.x) * tSpan) * scaleX;
      localRefY = (material.flatA.y + (material.flatB.y - material.flatA.y) * tSpan) * scaleY;
    }
  }

  const x = midX + inwardOffset * nx - (cosT * localRefX - sinT * localRefY);
  const y = midY + inwardOffset * ny - (sinT * localRefX + cosT * localRefY);

  const worldHull = transformLocalHull(
    material.localHull,
    x,
    y,
    cosT,
    sinT,
    scaleX,
    scaleY,
    HULL_SAFETY_PAD
  );
  if (!isConvexHullStrictlyInsidePolygon(worldHull, polygon, edgeBboxes)) {
    return null;
  }

  const toWorld = (lx: number, ly: number): Vec2 => ({
    x: x + (cosT * lx * scaleX - sinT * ly * scaleY),
    y: y + (sinT * lx * scaleX + cosT * ly * scaleY)
  });

  const flatA = toWorld(material.flatA.x, material.flatA.y);
  const flatB = toWorld(material.flatB.x, material.flatB.y);

  return {
    x: round(x, 3),
    y: round(y, 3),
    scaleX,
    scaleY,
    rotation: normalizeRotationDegrees(theta),
    flatA,
    flatB,
    blackThickness: material.borderThickness * sPerp
  };
}

/**
 * Prefer flatLength-aligned placement with tangent end extensions so adjacent
 * bars overlap seamlessly, falling back to totalSpan-aligned placement at corners.
 */
function tryPlaceWithOverlap(
  p0: Vec2,
  p1: Vec2,
  sPerpRequested: number,
  inwardOffset: number,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[]
): PlacedSegmentDeco | null {
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const segLen = Math.hypot(dx, dy);
  if (segLen < 0.15) return null;

  const tx = dx / segLen;
  const ty = dy / segLen;
  const ext = Math.min(segLen * 0.22, Math.max(0.8, sPerpRequested * material.borderThickness * 0.75));

  if (ext > 0.12) {
    const extStart = { x: p0.x - tx * ext, y: p0.y - ty * ext };
    const extEnd = { x: p1.x + tx * ext, y: p1.y + ty * ext };
    const both = tryPlaceFlatEdgeOnSegment(extStart, extEnd, sPerpRequested, inwardOffset, false, material, polygon, edgeBboxes);
    if (both) return both;
    const startOnly = tryPlaceFlatEdgeOnSegment(extStart, p1, sPerpRequested, inwardOffset, false, material, polygon, edgeBboxes);
    if (startOnly) return startOnly;
    const endOnly = tryPlaceFlatEdgeOnSegment(p0, extEnd, sPerpRequested, inwardOffset, false, material, polygon, edgeBboxes);
    if (endOnly) return endOnly;
  }

  const exactFlat = tryPlaceFlatEdgeOnSegment(p0, p1, sPerpRequested, inwardOffset, false, material, polygon, edgeBboxes);
  if (exactFlat) return exactFlat;

  return tryPlaceFlatEdgeOnSegment(p0, p1, sPerpRequested, inwardOffset, true, material, polygon, edgeBboxes);
}

function tryThinnedOnSegment(
  p0: Vec2,
  p1: Vec2,
  sPerpTarget: number,
  minSPerp: number,
  inwardOffset: number,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[]
): PlacedSegmentDeco | null {
  const full = tryPlaceWithOverlap(p0, p1, sPerpTarget, inwardOffset, material, polygon, edgeBboxes);
  if (full) return full;

  const floor = clamp(minSPerp, MIN_ADAPTIVE_SCALE, sPerpTarget);
  const minAttempt =
    tryPlaceFlatEdgeOnSegment(p0, p1, floor, inwardOffset, false, material, polygon, edgeBboxes) ??
    tryPlaceFlatEdgeOnSegment(p0, p1, floor, inwardOffset, true, material, polygon, edgeBboxes);
  if (!minAttempt) return null;

  let best = minAttempt;
  let lo = floor;
  let hi = sPerpTarget;
  for (let iter = 0; iter < 6; iter += 1) {
    const mid = (lo + hi) * 0.5;
    const cand =
      tryPlaceFlatEdgeOnSegment(p0, p1, mid, inwardOffset, false, material, polygon, edgeBboxes) ??
      tryPlaceFlatEdgeOnSegment(p0, p1, mid, inwardOffset, true, material, polygon, edgeBboxes);
    if (cand) {
      best = cand;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return best;
}

function fitSegmentRecursive(
  a: Vec2,
  b: Vec2,
  inwardOffset: number,
  sPerpTarget: number,
  isCurved: boolean,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[],
  out: PlacedSegmentDeco[],
  maxLayers: number,
  depth: number,
  state: { truncated: boolean; skippedTips: number }
): void {
  if (out.length >= maxLayers) {
    state.truncated = true;
    return;
  }

  const segLen = Math.hypot(b.x - a.x, b.y - a.y);
  if (segLen < 0.2) return;

  // Keep curved chords smoothly proportioned without making them too thin.
  const effectiveSPerp =
    isCurved && segLen < material.flatLength * sPerpTarget * 0.7
      ? Math.min(sPerpTarget, Math.max(sPerpTarget * 0.65, segLen / (material.flatLength * 0.45)))
      : sPerpTarget;

  // 1. If longer than max single-deco stretch, split WITH mandatory 10% overlap so zero middle gap!
  const maxAlongAllowed = Math.min(ORIGINAL_DECO_MAX_SCALE, effectiveSPerp * ORIGINAL_DECO_MAX_RATIO);
  const maxSingleLen = Math.max(1, material.flatLength * maxAlongAllowed * 0.94);
  if (segLen > maxSingleLen && depth < 3) {
    const pieces = Math.ceil(segLen / (maxSingleLen * 0.9));
    const overlapFrac = 0.05;
    for (let i = 0; i < pieces; i += 1) {
      const t0 = Math.max(0, i / pieces - (i > 0 ? overlapFrac : 0));
      const t1 = Math.min(1, (i + 1) / pieces + (i < pieces - 1 ? overlapFrac : 0));
      fitSegmentRecursive(
        lerpPoint(a, b, t0),
        lerpPoint(a, b, t1),
        inwardOffset,
        effectiveSPerp,
        isCurved,
        material,
        polygon,
        edgeBboxes,
        out,
        maxLayers,
        depth + 1,
        state
      );
      if (state.truncated) return;
    }
    return;
  }

  // 2. Try 1 single layer with healthy thickness floor (>= 65% of target).
  const healthyFloor = Math.max(MIN_ADAPTIVE_SCALE, effectiveSPerp * HEALTHY_SY_FLOOR_RATIO);
  const single = tryThinnedOnSegment(
    a,
    b,
    effectiveSPerp,
    healthyFloor,
    inwardOffset,
    material,
    polygon,
    edgeBboxes
  );
  if (single) {
    out.push(single);
    return;
  }

  // 3. Trim blocked corner end(s) at healthy thickness, then seal corner stubs recursively.
  if (depth < 3 && segLen > 1.8) {
    let trimLo = 0;
    let trimHi = 0.44;
    let central: { placed: PlacedSegmentDeco; t0: number; t1: number } | null = null;
    for (let iter = 0; iter < 6; iter += 1) {
      const trim = (trimLo + trimHi) * 0.5;
      const fit = tryThinnedOnSegment(
        lerpPoint(a, b, trim),
        lerpPoint(a, b, 1 - trim),
        effectiveSPerp,
        healthyFloor,
        inwardOffset,
        material,
        polygon,
        edgeBboxes
      );
      if (fit) {
        central = { placed: fit, t0: trim, t1: 1 - trim };
        trimHi = trim;
      } else {
        trimLo = trim;
      }
    }

    if (central && central.t1 - central.t0 >= 0.25) {
      let leftTrim = central.t0;
      {
        let lo = 0;
        let hi = leftTrim;
        for (let iter = 0; iter < 5; iter += 1) {
          const mid = (lo + hi) * 0.5;
          const fit = tryThinnedOnSegment(
            lerpPoint(a, b, mid),
            lerpPoint(a, b, central.t1),
            effectiveSPerp,
            healthyFloor,
            inwardOffset,
            material,
            polygon,
            edgeBboxes
          );
          if (fit) {
            central = { placed: fit, t0: mid, t1: central.t1 };
            leftTrim = mid;
            hi = mid;
          } else {
            lo = mid;
          }
        }
      }
      {
        let lo = central.t1;
        let hi = 1;
        for (let iter = 0; iter < 5; iter += 1) {
          const mid = (lo + hi) * 0.5;
          const fit = tryThinnedOnSegment(
            lerpPoint(a, b, leftTrim),
            lerpPoint(a, b, mid),
            effectiveSPerp,
            healthyFloor,
            inwardOffset,
            material,
            polygon,
            edgeBboxes
          );
          if (fit) {
            central = { placed: fit, t0: leftTrim, t1: mid };
            lo = mid;
          } else {
            hi = mid;
          }
        }
      }

      if (central.t0 > 0.02) {
        fitSegmentRecursive(
          a,
          lerpPoint(a, b, Math.min(1, central.t0 + 0.04)),
          inwardOffset,
          effectiveSPerp,
          isCurved,
          material,
          polygon,
          edgeBboxes,
          out,
          maxLayers,
          depth + 1,
          state
        );
        if (state.truncated) return;
      }
      if (out.length >= maxLayers) {
        state.truncated = true;
        return;
      }
      out.push(central.placed);
      if (central.t1 < 0.98) {
        fitSegmentRecursive(
          lerpPoint(a, b, Math.max(0, central.t1 - 0.04)),
          b,
          inwardOffset,
          effectiveSPerp,
          isCurved,
          material,
          polygon,
          edgeBboxes,
          out,
          maxLayers,
          depth + 1,
          state
        );
      }
      return;
    }
  }

  // 4. Tight corner / narrow neck: allow adaptive thinning or overlapping midpoint split.
  const thinSingle = tryThinnedOnSegment(
    a,
    b,
    effectiveSPerp,
    MIN_ADAPTIVE_SCALE,
    inwardOffset,
    material,
    polygon,
    edgeBboxes
  );
  if (thinSingle && (depth >= 2 || segLen <= 3.5 || thinSingle.blackThickness >= effectiveSPerp * material.borderThickness * 0.4)) {
    out.push(thinSingle);
    return;
  }

  if (depth < 4 && segLen > 1.0) {
    fitSegmentRecursive(a, lerpPoint(a, b, 0.55), inwardOffset, effectiveSPerp, isCurved, material, polygon, edgeBboxes, out, maxLayers, depth + 1, state);
    if (state.truncated) return;
    fitSegmentRecursive(lerpPoint(a, b, 0.45), b, inwardOffset, effectiveSPerp, isCurved, material, polygon, edgeBboxes, out, maxLayers, depth + 1, state);
    return;
  }

  if (thinSingle) {
    out.push(thinSingle);
    return;
  }
  state.skippedTips += 1;
}

interface PerimeterSample {
  x: number;
  y: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  s: number;
}

function buildPerimeterSamples(polygon: readonly Vec2[], step = 0.75): PerimeterSample[] {
  const samples: PerimeterSample[] = [];
  const n = polygon.length;
  let accumS = 0;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const tx = dx / len;
    const ty = dy / len;
    const nx = -ty;
    const ny = tx;
    const count = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k < count; k += 1) {
      const t = k / count;
      samples.push({
        x: a.x + dx * t,
        y: a.y + dy * t,
        tx,
        ty,
        nx,
        ny,
        s: accumS + len * t
      });
    }
    accumS += len;
  }
  return samples;
}

function isSampleCoveredByBlackEdge(sample: PerimeterSample, placed: readonly PlacedSegmentDeco[]): boolean {
  for (let i = 0; i < placed.length; i += 1) {
    const deco = placed[i];
    if (deco.blackThickness < 0.25) continue;
    const dx = deco.flatB.x - deco.flatA.x;
    const dy = deco.flatB.y - deco.flatA.y;
    const flatLen = Math.hypot(dx, dy);
    if (flatLen < 1e-5) continue;
    const ux = dx / flatLen;
    const uy = dy / flatLen;
    const rx = sample.x - deco.flatA.x;
    const ry = sample.y - deco.flatA.y;
    const along = rx * ux + ry * uy;
    if (along < 0 || along > flatLen) continue;
    const perpDist = Math.abs(rx * -uy + ry * ux);
    if (perpDist <= 0.36) return true;
  }
  return false;
}

function countNewlyCovered(
  candidate: PlacedSegmentDeco,
  samples: readonly PerimeterSample[],
  covered: Uint8Array
): number {
  let hits = 0;
  for (let k = 0; k < samples.length; k += 1) {
    if (!covered[k] && isSampleCoveredByBlackEdge(samples[k], [candidate])) {
      hits += 1;
    }
  }
  return hits;
}

function trySealSingleGapRun(
  runSamples: readonly PerimeterSample[],
  allSamples: readonly PerimeterSample[],
  covered: Uint8Array,
  sPerpTarget: number,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[]
): PlacedSegmentDeco[] {
  if (!runSamples.length) return [];
  const startSample = runSamples[0];
  const endSample = runSamples[runSamples.length - 1];
  const midSample = runSamples[runSamples.length >> 1];
  const chordLen = Math.hypot(endSample.x - startSample.x, endSample.y - startSample.y);
  const healthySealFloor = clamp(0.5 / Math.max(0.1, material.borderThickness), MIN_ADAPTIVE_SCALE, sPerpTarget);
  const dotTangents = startSample.tx * endSample.tx + startSample.ty * endSample.ty;

  // Candidate 1: chord across the uncovered gap (skip for sharp corners where a bisector cap fits better).
  if (chordLen >= 0.35 && dotTangents >= 0.5) {
    const { maxIn } = maxInwardExcursion(startSample, endSample, runSamples);
    const offset = Math.max(0, maxIn) + EDGE_CONTAINMENT_PAD;
    const ext = Math.min(4.5, Math.max(0.8, chordLen * 0.45));
    const extStart = { x: startSample.x - startSample.tx * ext, y: startSample.y - startSample.ty * ext };
    const extEnd = { x: endSample.x + endSample.tx * ext, y: endSample.y + endSample.ty * ext };

    const cands = [
      tryThinnedOnSegment(extStart, extEnd, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(extStart, endSample, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(startSample, extEnd, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(startSample, endSample, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(startSample, endSample, sPerpTarget, MIN_ADAPTIVE_SCALE, offset, material, polygon, edgeBboxes)
    ];
    let bestC1: PlacedSegmentDeco | null = null;
    let bestC1Hits = 0;
    for (const c of cands) {
      if (!c) continue;
      const hits = countNewlyCovered(c, allSamples, covered);
      if (hits > bestC1Hits || (hits > 0 && hits === bestC1Hits && bestC1 && c.blackThickness > bestC1.blackThickness)) {
        bestC1 = c;
        bestC1Hits = hits;
      }
    }
    if (bestC1 && bestC1Hits > 0) return [bestC1];
  }

  // Candidate 2: corner-bisector cap perpendicular to averaged inward normal at the gap midpoint,
  // choosing the placement that covers the MOST currently uncovered samples.
  const bnx = startSample.nx + midSample.nx + endSample.nx;
  const bny = startSample.ny + midSample.ny + endSample.ny;
  const bLen = Math.hypot(bnx, bny);
  if (bLen > 1e-4) {
    const baseNx = bnx / bLen;
    const baseNy = bny / bLen;
    const baseTx = baseNy;
    const baseTy = -baseNx;
    let bestCap: PlacedSegmentDeco | null = null;
    let bestCapHits = 0;
    let bestCapExtraIn = Infinity;
    for (const angleNudge of [0, 0.26, -0.26]) {
      const ca = Math.cos(angleNudge);
      const sa = Math.sin(angleNudge);
      const tx = baseTx * ca - baseTy * sa;
      const ty = baseTx * sa + baseTy * ca;
      for (const hl of [4.0, 2.5, 1.6, 1.0, 0.6]) {
        const capA = { x: midSample.x - tx * hl, y: midSample.y - ty * hl };
        const capB = { x: midSample.x + tx * hl, y: midSample.y + ty * hl };
        for (const extraIn of [0.08, 0.16, 0.26, 0.38, 0.5]) {
          const cand =
            tryThinnedOnSegment(capA, capB, Math.min(sPerpTarget, 0.9), healthySealFloor, extraIn, material, polygon, edgeBboxes) ??
            tryThinnedOnSegment(capA, capB, Math.min(sPerpTarget, 0.9), MIN_ADAPTIVE_SCALE, extraIn, material, polygon, edgeBboxes);
          if (!cand) continue;
          const hits = countNewlyCovered(cand, allSamples, covered);
          if (
            hits > bestCapHits ||
            (hits > 0 && hits === bestCapHits && extraIn < bestCapExtraIn)
          ) {
            bestCap = cand;
            bestCapHits = hits;
            bestCapExtraIn = extraIn;
          }
          break;
        }
      }
    }
    if (bestCap && bestCapHits > 0) return [bestCap];
  }

  // Candidate 3: sharp acute vertex tips — pick best incoming/outgoing arm that actually covers new samples.
  const results: PlacedSegmentDeco[] = [];
  const tryBestArm = (anchor: Vec2, tx: number, ty: number, dirSign: 1 | -1): PlacedSegmentDeco | null => {
    let bestArm: PlacedSegmentDeco | null = null;
    let bestHits = 0;
    let bestExtraIn = Infinity;
    for (const armLen of [8.0, 5.0, 3.0, 1.8, 1.0, 0.6]) {
      const pA = dirSign === 1 ? anchor : { x: anchor.x - tx * armLen, y: anchor.y - ty * armLen };
      const pB = dirSign === 1 ? { x: anchor.x + tx * armLen, y: anchor.y + ty * armLen } : anchor;
      for (const extraIn of [0.08, 0.18, 0.3, 0.44]) {
        const cand =
          tryPlaceFlatEdgeOnSegment(pA, pB, healthySealFloor, extraIn, true, material, polygon, edgeBboxes) ??
          tryPlaceFlatEdgeOnSegment(pA, pB, MIN_ADAPTIVE_SCALE, extraIn, true, material, polygon, edgeBboxes);
        if (!cand) continue;
        const hits = countNewlyCovered(cand, allSamples, covered);
        if (hits > bestHits || (hits > 0 && hits === bestHits && extraIn < bestExtraIn)) {
          bestArm = cand;
          bestHits = hits;
          bestExtraIn = extraIn;
        }
        break;
      }
    }
    return bestHits > 0 ? bestArm : null;
  };

  const inArm = tryBestArm(midSample, startSample.tx, startSample.ty, -1);
  if (inArm) results.push(inArm);
  const outArm = tryBestArm(midSample, endSample.tx, endSample.ty, 1);
  if (outArm) results.push(outArm);
  if (results.length > 0) return results;

  // Candidate 4: acute-tip micro-wedge fallback (for ~30 deg needle tips where wider pieces cannot fit
  // within strict 1.05 tolerance; tucks a solid >= 0.5px-black wedge strictly inside within 2.0 units of the tip).
  const solidTipSPerp = clamp(0.6 / Math.max(0.1, material.borderThickness), MIN_ADAPTIVE_SCALE, sPerpTarget);
  const axes: Array<[number, number]> = [];
  if (bLen > 1e-4) {
    const baseTx = bny / bLen;
    const baseTy = -bnx / bLen;
    for (const ang of [0, 0.35, -0.35]) {
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      axes.push([baseTx * ca - baseTy * sa, baseTx * sa + baseTy * ca]);
    }
  }
  axes.push([startSample.tx, startSample.ty], [endSample.tx, endSample.ty]);

  let bestTip: PlacedSegmentDeco | null = null;
  let bestTipDistSq = Infinity;
  for (const sPerpCand of [solidTipSPerp, MIN_ADAPTIVE_SCALE]) {
    for (const extraIn of [0.08, 0.18, 0.3, 0.44, 0.58]) {
      for (const [tx, ty] of axes) {
        for (const hl of [1.4, 0.9, 0.55, 0.35]) {
          const pA = { x: midSample.x - tx * hl, y: midSample.y - ty * hl };
          const pB = { x: midSample.x + tx * hl, y: midSample.y + ty * hl };
          const cand = tryPlaceFlatEdgeOnSegment(pA, pB, sPerpCand, extraIn, true, material, polygon, edgeBboxes);
          if (!cand || cand.blackThickness < 0.2) continue;
          const { distSq } = distancePointToSegmentSquared(
            midSample.x,
            midSample.y,
            cand.flatA.x,
            cand.flatA.y,
            cand.flatB.x,
            cand.flatB.y
          );
          if (distSq <= 0.68 * 0.68 && (distSq < bestTipDistSq || (bestTip && Math.abs(distSq - bestTipDistSq) < 0.05 && cand.blackThickness > bestTip.blackThickness))) {
            bestTip = cand;
            bestTipDistSq = distSq;
          }
        }
      }
      if (bestTip) break;
    }
    if (bestTip) break;
  }
  return bestTip ? [bestTip] : [];
}

/**
 * Seal any remaining boundary gaps (especially sharp convex corners, acute tips,
 * wrap-around joints, or tight curve bends) strictly inside the polygon.
 */
function sealRemainingBoundaryGaps(
  samples: readonly PerimeterSample[],
  placed: PlacedSegmentDeco[],
  sPerpTarget: number,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[],
  maxLayers: number
): number {
  const n = samples.length;
  if (!n) return 1;
  const covered = new Uint8Array(n);
  let coveredCount = 0;
  for (let i = 0; i < n; i += 1) {
    if (isSampleCoveredByBlackEdge(samples[i], placed)) {
      covered[i] = 1;
      coveredCount += 1;
    }
  }

  for (let pass = 0; pass < 4 && coveredCount < n && placed.length < maxLayers; pass += 1) {
    // Rotate scan start to a covered sample so wrap-around gaps crossing 0..n-1 are merged into one run.
    let startOffset = 0;
    while (startOffset < n && !covered[startOffset]) {
      startOffset += 1;
    }
    if (startOffset === n) startOffset = 0;

    let addedInPass = 0;
    let scanned = 0;
    while (scanned < n && placed.length < maxLayers) {
      const idx = (startOffset + scanned) % n;
      if (covered[idx]) {
        scanned += 1;
        continue;
      }

      const runIndices: number[] = [];
      while (scanned < n && !covered[(startOffset + scanned) % n]) {
        runIndices.push((startOffset + scanned) % n);
        scanned += 1;
      }

      // Split at actual corners (dot < 0.72) or genuinely long straight runs (> 14 units).
      const subRuns: number[][] = [];
      const queue: number[][] = [runIndices];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (cur.length >= 5) {
          const first = samples[cur[0]];
          const last = samples[cur[cur.length - 1]];
          const approxLen = cur.length * 0.5;
          const dot = first.tx * last.tx + first.ty * last.ty;
          if (dot < 0.72 || approxLen > 14.0) {
            let splitAt = cur.length >> 1;
            if (dot < 0.72) {
              let minDot = 1;
              for (let k = 1; k < cur.length - 1; k += 1) {
                const prev = samples[cur[k - 1]];
                const next = samples[cur[k + 1]];
                const localDot = prev.tx * next.tx + prev.ty * next.ty;
                if (localDot < minDot) {
                  minDot = localDot;
                  splitAt = k;
                }
              }
            }
            if (splitAt > 0 && splitAt < cur.length - 1) {
              queue.unshift(cur.slice(0, splitAt + 1), cur.slice(splitAt));
              continue;
            }
          }
        }
        subRuns.push(cur);
      }

      for (const sub of subRuns) {
        if (placed.length >= maxLayers) break;
        const stillUncovered = sub.filter((k) => !covered[k]);
        if (!stillUncovered.length) continue;
        const subSamples = stillUncovered.map((k) => samples[k]);
        const sealers = trySealSingleGapRun(subSamples, samples, covered, sPerpTarget, material, polygon, edgeBboxes);
        for (const sealer of sealers) {
          if (placed.length >= maxLayers) break;
          const strictHits = countNewlyCovered(sealer, samples, covered);
          if (strictHits > 0) {
            placed.push(sealer);
            addedInPass += 1;
            for (let k = 0; k < n; k += 1) {
              if (!covered[k] && isSampleCoveredByBlackEdge(samples[k], [sealer])) {
                covered[k] = 1;
                coveredCount += 1;
              }
            }
          } else if (sealer.blackThickness >= 0.2) {
            // Acute-tip micro-wedge fallback: accept only if flush within 0.68 local units of an uncovered sample.
            let nearHits = 0;
            for (const k of stillUncovered) {
              if (covered[k]) continue;
              const { distSq } = distancePointToSegmentSquared(
                samples[k].x,
                samples[k].y,
                sealer.flatA.x,
                sealer.flatA.y,
                sealer.flatB.x,
                sealer.flatB.y
              );
              if (distSq <= 0.68 * 0.68) nearHits += 1;
            }
            if (nearHits > 0) {
              placed.push(sealer);
              addedInPass += 1;
              for (let k = 0; k < n; k += 1) {
                if (covered[k]) continue;
                const { distSq } = distancePointToSegmentSquared(
                  samples[k].x,
                  samples[k].y,
                  sealer.flatA.x,
                  sealer.flatA.y,
                  sealer.flatB.x,
                  sealer.flatB.y
                );
                if (distSq <= 0.68 * 0.68) {
                  covered[k] = 1;
                  coveredCount += 1;
                }
              }
            }
          }
        }
      }
    }

    if (addedInPass === 0) break;
  }

  return coveredCount / n;
}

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
