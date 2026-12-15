import {
  distancePointToSegmentSquared,
  type SampledPinBoundary,
  type Vec2
} from '../pinOutlineGeometry';
import type { BoundarySegment } from './types';

export function lerpPoint(a: Vec2, b: Vec2, t: number): Vec2 {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t
  };
}

/**
 * Douglas-Peucker returning kept indices so each simplified chord retains its
 * exact slice of dense curve points for concave inward-excursion checks.
 */
export function simplifyIndicesDouglasPeucker(points: readonly Vec2[], tolerance: number): number[] {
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

export function maxInwardExcursion(a: Vec2, b: Vec2, densePoints: readonly Vec2[]): { maxIn: number; deepestIdx: number } {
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

export function buildNormalizedSegments(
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
