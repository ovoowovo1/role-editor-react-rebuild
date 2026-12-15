import {
  ORIGINAL_DECO_MAX_RATIO,
  ORIGINAL_DECO_MAX_SCALE,
  ORIGINAL_DECO_MIN_RATIO,
  ORIGINAL_DECO_MIN_SCALE
} from '../../../constants/editor';
import { clamp, normalizeRotationDegrees, round } from '../../math';
import {
  isConvexHullStrictlyInsidePolygon,
  transformLocalHull,
  type EdgeBbox,
  type Vec2
} from '../pinOutlineGeometry';
import type { PinOutlineMaterialSpec } from '../pinOutlineMaterials';
import { lerpPoint } from './simplify';
import {
  HEALTHY_SY_FLOOR_RATIO,
  HULL_SAFETY_PAD,
  MIN_ADAPTIVE_SCALE,
  type PlacedSegmentDeco
} from './types';

export function tryPlaceFlatEdgeOnSegment(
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
export function tryPlaceWithOverlap(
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

export function tryThinnedOnSegment(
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

export function fitSegmentRecursive(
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
