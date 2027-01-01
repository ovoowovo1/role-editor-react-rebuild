import type { PinEdgeConfig, PinOutlineDraft, PinPoint } from '../../types/pinOutline';
import { compilePinFormula, DEFAULT_PIN_FORMULA } from './pinOutlineFormula';

export interface Vec2 {
  x: number;
  y: number;
}

export interface EdgeBbox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SampledPinEdge {
  pinId: string;
  startIndex: number;
  endIndex: number;
  mode: PinEdgeConfig['mode'];
  points: Vec2[];
  error?: string;
  endpointShifted: boolean;
}

export interface SampledPinBoundary {
  isClosed: boolean;
  edges: SampledPinEdge[];
  /** Closed polygon points normalized to positive signed area (Y-down CW: inward normal is (-ty, +tx)). */
  polygon: Vec2[];
  /** True when the original pin order had negative signed area and was reversed to normalize winding. */
  wasReversed: boolean;
  signedArea: number;
  perimeter: number;
  edgeErrors: Record<string, string>;
  endpointShiftedEdgeIds: string[];
  hasSelfIntersection: boolean;
}

export function defaultCurveControlPoint(a: Vec2, b: Vec2): Vec2 {
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2
  };
}

export function resolveCurveControlPoint(draft: PinOutlineDraft, a: PinPoint, b: PinPoint): Vec2 | null {
  const cfg = getEdgeConfig(draft, a.id);
  if (cfg.mode !== 'curve') return null;
  const fallback = defaultCurveControlPoint(a, b);
  return {
    x: Number.isFinite(cfg.controlX) ? (cfg.controlX as number) : fallback.x,
    y: Number.isFinite(cfg.controlY) ? (cfg.controlY as number) : fallback.y
  };
}

export function getEdgeConfig(draft: PinOutlineDraft, pinId: string): PinEdgeConfig {
  return draft.edgesByPinId[pinId] ?? { mode: 'line' };
}

export function distancePointToSegmentSquared(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): { distSq: number; t: number; projX: number; projY: number } {
  const abx = bx - ax;
  const aby = by - ay;
  const abLenSq = abx * abx + aby * aby;
  let t = 0;
  if (abLenSq > 1e-12) {
    t = ((px - ax) * abx + (py - ay) * aby) / abLenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const projX = ax + abx * t;
  const projY = ay + aby * t;
  const dx = px - projX;
  const dy = py - projY;
  return { distSq: dx * dx + dy * dy, t, projX, projY };
}

export function simplifyIndicesDouglasPeucker(points: readonly Vec2[], tolerance: number): number[] {
  const n = points.length;
  if (n <= 2) return n === 2 ? [0, 1] : n === 1 ? [0] : [];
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
    let farthestIdx = -1;
    for (let i = start + 1; i < end; i += 1) {
      const { distSq } = distancePointToSegmentSquared(points[i].x, points[i].y, a.x, a.y, b.x, b.y);
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        farthestIdx = i;
      }
    }
    if (maxDistSq > tolSq && farthestIdx > start && farthestIdx < end) {
      keep[farthestIdx] = 1;
      stack.push([start, farthestIdx], [farthestIdx, end]);
    }
  }

  const indices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (keep[i]) indices.push(i);
  }
  return indices;
}

export function simplifyPolylineDouglasPeucker(points: readonly Vec2[], tolerance: number): Vec2[] {
  if (points.length <= 2) return points.slice();
  return simplifyIndicesDouglasPeucker(points, tolerance).map(i => points[i]);
}

function sampleSingleEdge(a: PinPoint, b: PinPoint, config: PinEdgeConfig, stepSize: number): { points: Vec2[]; error?: string; endpointShifted: boolean } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const chordLen = Math.hypot(dx, dy);

  if (chordLen < 1e-6) {
    return {
      points: [
        { x: a.x, y: a.y },
        { x: b.x, y: b.y }
      ],
      endpointShifted: false
    };
  }

  if (config.mode === 'curve') {
    const fallback = defaultCurveControlPoint(a, b);
    const ctrl = {
      x: Number.isFinite(config.controlX) ? (config.controlX as number) : fallback.x,
      y: Number.isFinite(config.controlY) ? (config.controlY as number) : fallback.y
    };
    const polyLen = Math.hypot(ctrl.x - a.x, ctrl.y - a.y) + Math.hypot(b.x - ctrl.x, b.y - ctrl.y);
    const steps = Math.max(8, Math.min(240, Math.ceil(polyLen / Math.max(0.25, stepSize))));
    const points: Vec2[] = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const u = 1 - t;
      points.push({
        x: u * u * a.x + 2 * u * t * ctrl.x + t * t * b.x,
        y: u * u * a.y + 2 * u * t * ctrl.y + t * t * b.y
      });
    }
    return { points, endpointShifted: false };
  }

  if (config.mode === 'formula') {
    const expression = config.formula ?? DEFAULT_PIN_FORMULA;
    const compiled = compilePinFormula(expression);
    if (!compiled.ok) {
      return {
        points: [
          { x: a.x, y: a.y },
          { x: b.x, y: b.y }
        ],
        error: compiled.error,
        endpointShifted: false
      };
    }

    const ux = dx / chordLen;
    const uy = dy / chordLen;
    const nx = -uy;
    const ny = ux;

    const v0 = compiled.evaluate(0, chordLen);
    const v1 = compiled.evaluate(1, chordLen);
    if (!Number.isFinite(v0) || !Number.isFinite(v1)) {
      return {
        points: [
          { x: a.x, y: a.y },
          { x: b.x, y: b.y }
        ],
        error: 'Formula produces non-finite values',
        endpointShifted: false
      };
    }
    const endpointShifted = Math.abs(v0) > 1e-4 || Math.abs(v1) > 1e-4;
    const steps = Math.max(16, Math.min(240, Math.ceil(chordLen / Math.max(0.25, stepSize)) * 2));
    const points: Vec2[] = [];

    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const rawV = compiled.evaluate(t, chordLen);
      if (!Number.isFinite(rawV)) {
        return {
          points: [
            { x: a.x, y: a.y },
            { x: b.x, y: b.y }
          ],
          error: 'Formula produces non-finite values',
          endpointShifted: false
        };
      }
      const pinnedV = rawV - ((1 - t) * v0 + t * v1);
      points.push({
        x: a.x + dx * t + nx * pinnedV,
        y: a.y + dy * t + ny * pinnedV
      });
    }
    return { points, endpointShifted };
  }

  // Straight line
  const steps = Math.max(1, Math.min(200, Math.ceil(chordLen / Math.max(0.25, stepSize))));
  const points: Vec2[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    points.push({
      x: a.x + dx * t,
      y: a.y + dy * t
    });
  }
  return { points, endpointShifted: false };
}

export function polygonSignedArea(polygon: readonly Vec2[]): number {
  const n = polygon.length;
  if (n < 3) return 0;
  let area2 = 0;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2 * 0.5;
}

function cross2d(p: Vec2, q: Vec2, r: Vec2): number {
  return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
}

function segmentsStrictlyCross(d1: number, d2: number, d3: number, d4: number, eps: number): boolean {
  return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}

function segmentsProperlyIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const eps = 1e-6;
  return segmentsStrictlyCross(cross2d(a, b, c), cross2d(a, b, d), cross2d(c, d, a), cross2d(c, d, b), eps);
}

function pointOnSegment(p: Vec2, a: Vec2, b: Vec2, eps = 1e-6): boolean {
  return p.x >= Math.min(a.x, b.x) - eps && p.x <= Math.max(a.x, b.x) + eps && p.y >= Math.min(a.y, b.y) - eps && p.y <= Math.max(a.y, b.y) + eps;
}

function segmentsIntersectOrTouch(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const eps = 1e-6;
  const d1 = cross2d(a, b, c);
  const d2 = cross2d(a, b, d);
  const d3 = cross2d(c, d, a);
  const d4 = cross2d(c, d, b);

  if (segmentsStrictlyCross(d1, d2, d3, d4, eps)) return true;
  if (Math.abs(d1) <= eps && pointOnSegment(c, a, b, eps)) return true;
  if (Math.abs(d2) <= eps && pointOnSegment(d, a, b, eps)) return true;
  if (Math.abs(d3) <= eps && pointOnSegment(a, c, d, eps)) return true;
  if (Math.abs(d4) <= eps && pointOnSegment(b, c, d, eps)) return true;
  return false;
}

function detectSelfIntersection(polygon: readonly Vec2[], bboxes: readonly EdgeBbox[]): boolean {
  const n = polygon.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i += 1) {
    const bi = bboxes[i];
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const bj = bboxes[j];
      if (bi.maxX < bj.minX || bj.maxX < bi.minX || bi.maxY < bj.minY || bj.maxY < bi.minY) continue;
      if (segmentsProperlyIntersect(a, b, polygon[j], polygon[(j + 1) % n])) {
        return true;
      }
    }
  }
  return false;
}

export function buildEdgeBboxes(polygon: readonly Vec2[]): EdgeBbox[] {
  const n = polygon.length;
  const bboxes: EdgeBbox[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    bboxes[i] = {
      minX: a.x < b.x ? a.x : b.x,
      minY: a.y < b.y ? a.y : b.y,
      maxX: a.x > b.x ? a.x : b.x,
      maxY: a.y > b.y ? a.y : b.y
    };
  }
  return bboxes;
}

export function samplePinOutlineBoundary(draft: PinOutlineDraft, stepSize = 0.6): SampledPinBoundary {
  const pins = draft.pins;
  const edges: SampledPinEdge[] = [];
  const edgeErrors: Record<string, string> = {};
  const endpointShiftedEdgeIds: string[] = [];

  if (pins.length < 2) {
    return {
      isClosed: false,
      edges,
      polygon: [],
      wasReversed: false,
      signedArea: 0,
      perimeter: 0,
      edgeErrors,
      endpointShiftedEdgeIds,
      hasSelfIntersection: false
    };
  }

  const isClosed = pins.length >= 3;
  const edgeCount = isClosed ? pins.length : 1;

  for (let i = 0; i < edgeCount; i += 1) {
    const startIndex = i;
    const endIndex = (i + 1) % pins.length;
    const a = pins[startIndex];
    const b = pins[endIndex];
    const config = getEdgeConfig(draft, a.id);
    const sampled = sampleSingleEdge(a, b, config, stepSize);
    if (sampled.error) {
      edgeErrors[a.id] = sampled.error;
    }
    if (sampled.endpointShifted) {
      endpointShiftedEdgeIds.push(a.id);
    }
    edges.push({
      pinId: a.id,
      startIndex,
      endIndex,
      mode: config.mode,
      points: sampled.points,
      error: sampled.error,
      endpointShifted: sampled.endpointShifted
    });
  }

  if (!isClosed) {
    return {
      isClosed: false,
      edges,
      polygon: [],
      wasReversed: false,
      signedArea: 0,
      perimeter: 0,
      edgeErrors,
      endpointShiftedEdgeIds,
      hasSelfIntersection: false
    };
  }

  const rawPolygon: Vec2[] = [];
  for (const edge of edges) {
    for (let i = 0; i < edge.points.length - 1; i += 1) {
      const pt = edge.points[i];
      const prev = rawPolygon[rawPolygon.length - 1];
      if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-4) {
        rawPolygon.push(pt);
      }
    }
  }
  while (
    rawPolygon.length > 1 &&
    Math.hypot(rawPolygon[rawPolygon.length - 1].x - rawPolygon[0].x, rawPolygon[rawPolygon.length - 1].y - rawPolygon[0].y) <= 1e-4
  ) {
    rawPolygon.pop();
  }

  const rawSignedArea = polygonSignedArea(rawPolygon);
  const wasReversed = rawSignedArea < 0;
  const polygon = wasReversed ? rawPolygon.slice().reverse() : rawPolygon;
  const signedArea = Math.abs(rawSignedArea);

  let perimeter = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    perimeter += Math.hypot(b.x - a.x, b.y - a.y);
  }

  const bboxes = buildEdgeBboxes(polygon);
  const hasSelfIntersection = detectSelfIntersection(polygon, bboxes);

  return {
    isClosed: true,
    edges,
    polygon,
    wasReversed,
    signedArea,
    perimeter,
    edgeErrors,
    endpointShiftedEdgeIds,
    hasSelfIntersection
  };
}

export function pointInPolygon(x: number, y: number, polygon: readonly Vec2[]): boolean {
  const n = polygon.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function transformLocalHull(
  localHull: readonly Vec2[],
  x: number,
  y: number,
  cosT: number,
  sinT: number,
  scaleX: number,
  scaleY: number,
  outwardPad = 0
): Vec2[] {
  const n = localHull.length;
  if (n === 0) return [];
  let cx = 0;
  let cy = 0;
  const scaled: Vec2[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const sx = localHull[i].x * scaleX;
    const sy = localHull[i].y * scaleY;
    scaled[i] = { x: sx, y: sy };
    cx += sx;
    cy += sy;
  }
  cx /= n;
  cy /= n;

  const result: Vec2[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    let lx = scaled[i].x;
    let ly = scaled[i].y;
    if (outwardPad > 0) {
      const dx = lx - cx;
      const dy = ly - cy;
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) {
        lx += (dx / len) * outwardPad;
        ly += (dy / len) * outwardPad;
      }
    }
    result[i] = {
      x: x + (cosT * lx - sinT * ly),
      y: y + (sinT * lx + cosT * ly)
    };
  }
  return result;
}

/**
 * Exact mathematical containment test: a convex hull polygon lies strictly
 * inside a closed polygon iff every hull vertex is strictly inside the polygon
 * AND no hull edge intersects or touches any polygon edge.
 */
export function isConvexHullStrictlyInsidePolygon(worldHull: readonly Vec2[], polygon: readonly Vec2[], edgeBboxes: readonly EdgeBbox[]): boolean {
  const m = worldHull.length;
  const n = polygon.length;
  if (m < 3 || n < 3) return false;

  let hMinX = Infinity;
  let hMinY = Infinity;
  let hMaxX = -Infinity;
  let hMaxY = -Infinity;

  for (let i = 0; i < m; i += 1) {
    const v = worldHull[i];
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return false;
    if (!pointInPolygon(v.x, v.y, polygon)) return false;
    if (v.x < hMinX) hMinX = v.x;
    if (v.y < hMinY) hMinY = v.y;
    if (v.x > hMaxX) hMaxX = v.x;
    if (v.y > hMaxY) hMaxY = v.y;
  }

  for (let j = 0; j < n; j += 1) {
    const pb = edgeBboxes[j];
    if (pb.maxX < hMinX || pb.minX > hMaxX || pb.maxY < hMinY || pb.minY > hMaxY) {
      continue;
    }
    const p0 = polygon[j];
    const p1 = polygon[(j + 1) % n];

    for (let i = 0; i < m; i += 1) {
      const h0 = worldHull[i];
      const h1 = worldHull[(i + 1) % m];
      const eMinX = h0.x < h1.x ? h0.x : h1.x;
      const eMaxX = h0.x > h1.x ? h0.x : h1.x;
      const eMinY = h0.y < h1.y ? h0.y : h1.y;
      const eMaxY = h0.y > h1.y ? h0.y : h1.y;
      if (pb.maxX < eMinX || pb.minX > eMaxX || pb.maxY < eMinY || pb.minY > eMaxY) {
        continue;
      }
      if (segmentsIntersectOrTouch(h0, h1, p0, p1)) {
        return false;
      }
    }
  }

  return true;
}

export function isEllipseStrictlyInsidePolygon(
  cx: number,
  cy: number,
  cosT: number,
  sinT: number,
  rx: number,
  ry: number,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[]
): boolean {
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(rx) || !Number.isFinite(ry)) {
    return false;
  }
  if (rx <= 1e-6 || ry <= 1e-6 || polygon.length < 3) return false;
  if (!pointInPolygon(cx, cy, polygon)) return false;

  const halfX = Math.hypot(rx * cosT, ry * sinT);
  const halfY = Math.hypot(rx * sinT, ry * cosT);
  const minX = cx - halfX;
  const maxX = cx + halfX;
  const minY = cy - halfY;
  const maxY = cy + halfY;
  const invRx = 1 / rx;
  const invRy = 1 / ry;
  const n = polygon.length;
  const threshold = 1 - 1e-6;

  for (let i = 0; i < n; i += 1) {
    const bbox = edgeBboxes[i];
    if (bbox.maxX < minX || bbox.minX > maxX || bbox.maxY < minY || bbox.minY > maxY) {
      continue;
    }

    const a = polygon[i];
    const b = polygon[(i + 1) % n];

    const dx0 = a.x - cx;
    const dy0 = a.y - cy;
    const u0 = (dx0 * cosT + dy0 * sinT) * invRx;
    const v0 = (-dx0 * sinT + dy0 * cosT) * invRy;

    const dx1 = b.x - cx;
    const dy1 = b.y - cy;
    const u1 = (dx1 * cosT + dy1 * sinT) * invRx;
    const v1 = (-dx1 * sinT + dy1 * cosT) * invRy;

    const { distSq } = distancePointToSegmentSquared(0, 0, u0, v0, u1, v1);
    if (distSq < threshold) {
      return false;
    }
  }

  return true;
}
