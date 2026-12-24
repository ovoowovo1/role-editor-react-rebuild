import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { distancePointToSegmentSquared, type Vec2 } from '../pinOutlineGeometry';
import { isSolidBlack } from './qualityValidator';
import type { Grid, Material, Shape } from './types';

export interface BoundarySpec {
  edgeDeadZone: number;
  minCaliperWidth: number;
  minScale: number;
}

export function resolveEffectiveMinScale(minDecoScale?: number, shapeExtent?: number): number {
  const req = Math.max(ORIGINAL_DECO_MIN_SCALE, minDecoScale ?? ORIGINAL_DECO_MIN_SCALE);
  if (shapeExtent && Number.isFinite(shapeExtent)) {
    return Math.min(req, Math.max(ORIGINAL_DECO_MIN_SCALE, shapeExtent / 150));
  }
  return req;
}

export function measureMaterialInset(
  m: Material,
  white: boolean,
  threshold: number
): { minSolidInset: number; minCaliperWidth: number } {
  const hull = m.hull;
  const hullLen = hull.length;
  let minSolidInset = Infinity;

  if (hullLen >= 3) {
    const whiteChroma = Math.max(8, threshold);
    const { width, height, rgba, originX, originY } = m;
    for (let y = 0; y < height; y++) {
      const py = originY + y + 0.5;
      const row = y * width * 4;
      for (let x = 0; x < width; x++) {
        const k = row + x * 4;
        const a = rgba[k + 3];
        if (a < 245) continue;
        const r = rgba[k];
        const g = rgba[k + 1];
        const b = rgba[k + 2];
        const solid = white
          ? 255 - Math.min(r, g, b) <= threshold && Math.max(r, g, b) - Math.min(r, g, b) <= whiteChroma
          : isSolidBlack(r, g, b, a, threshold);
        if (!solid) continue;

        const px = originX + x + 0.5;
        let distSq = Infinity;
        for (let i = 0; i < hullLen; i++) {
          const p0 = hull[i];
          const p1 = hull[(i + 1) % hullLen];
          const dSq = distancePointToSegmentSquared(px, py, p0.x, p0.y, p1.x, p1.y).distSq;
          if (dSq < distSq) distSq = dSq;
        }
        const d = Math.sqrt(distSq);
        if (d < minSolidInset) minSolidInset = d;
      }
    }
  }

  if (!Number.isFinite(minSolidInset)) {
    minSolidInset = 2.0;
  }

  let minCaliperWidth = Infinity;
  if (hullLen >= 3) {
    for (let i = 0; i < hullLen; i++) {
      const p0 = hull[i];
      const p1 = hull[(i + 1) % hullLen];
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) continue;
      const nx = -dy / len;
      const ny = dx / len;
      let lo = Infinity;
      let hi = -Infinity;
      for (let j = 0; j < hullLen; j++) {
        const proj = hull[j].x * nx + hull[j].y * ny;
        if (proj < lo) lo = proj;
        if (proj > hi) hi = proj;
      }
      const span = hi - lo;
      if (span < minCaliperWidth) minCaliperWidth = span;
    }
  }
  if (!Number.isFinite(minCaliperWidth) || minCaliperWidth <= 0) {
    minCaliperWidth = Math.min(m.width, m.height) + 2;
  }

  return { minSolidInset, minCaliperWidth };
}

export function computeBoundarySpec(
  pool: readonly Material[],
  white: boolean,
  threshold: number,
  minDecoScale?: number,
  shapeExtent?: number
): BoundarySpec {
  let minInset = Infinity;
  let minCaliper = Infinity;
  for (const m of pool) {
    const info = measureMaterialInset(m, white, threshold);
    if (info.minSolidInset < minInset) minInset = info.minSolidInset;
    if (info.minCaliperWidth < minCaliper) minCaliper = info.minCaliperWidth;
  }
  if (!Number.isFinite(minInset)) minInset = white ? 2.0 : 1.0;
  if (!Number.isFinite(minCaliper)) minCaliper = 12;

  const minScale = resolveEffectiveMinScale(minDecoScale, shapeExtent);
  const snapPad = minScale >= 0.01 ? 0.0012 : 0.00025;
  return {
    edgeDeadZone: minScale * minInset + snapPad,
    minCaliperWidth: minCaliper,
    minScale
  };
}

interface MergedSide {
  a: Vec2;
  b: Vec2;
  angle: number;
  dx: number;
  dy: number;
  len: number;
}

function mergeCollinearSides(polygon: readonly Vec2[]): MergedSide[] {
  const n = polygon.length;
  if (n < 3) return [];
  const raw: MergedSide[] = [];
  for (let i = 0; i < n; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) continue;
    const angle = Math.atan2(dy, dx);
    const prev = raw[raw.length - 1];
    if (prev && Math.cos(prev.angle - angle) > 1 - 1e-10) {
      prev.b = b;
      prev.dx = b.x - prev.a.x;
      prev.dy = b.y - prev.a.y;
      prev.len = Math.hypot(prev.dx, prev.dy);
      prev.angle = Math.atan2(prev.dy, prev.dx);
    } else {
      raw.push({ a, b, angle, dx, dy, len });
    }
  }
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if (Math.cos(last.angle - first.angle) > 1 - 1e-10) {
      first.a = last.a;
      first.dx = first.b.x - first.a.x;
      first.dy = first.b.y - first.a.y;
      first.len = Math.hypot(first.dx, first.dy);
      first.angle = Math.atan2(first.dy, first.dx);
      raw.pop();
    }
  }
  return raw;
}

/** In a narrow dead-zone, only cells near sampled edge boxes can qualify.
 * A bounded L1 diamond checks exactly the original Manhattan predicate,
 * including the virtual zero cells immediately outside the grid. */
function hasOutsideWithin(grid: Grid, x: number, y: number, radius: number): boolean {
  const { width, height, zone } = grid;
  if (x + 1 <= radius || width - x <= radius || y + 1 <= radius || height - y <= radius) return true;
  const row = y * width;
  // Most boundary cells see the outside along an axis, avoiding the full diamond.
  if (zone[row + x - radius] === 0 || zone[row + x + radius] === 0 ||
      zone[(y - radius) * width + x] === 0 || zone[(y + radius) * width + x] === 0) return true;
  for (let dy = -radius; dy <= radius; dy++) {
    const half = radius - Math.abs(dy);
    const base = (y + dy) * width + x;
    for (let dx = -half; dx <= half; dx++) if (zone[base + dx] === 0) return true;
  }
  return false;
}

function sparseEdgeMargin(grid: Grid, shape: Shape, margin: number, radius: number): number | null {
  const { width, height, zone, step, x: gx, y: gy } = grid;
  if (!Number.isInteger(radius) || radius < 1 || radius > 16 || !(step > 0 && Number.isFinite(step)) ||
      !Number.isFinite(margin) || !Number.isFinite(gx) || !Number.isFinite(gy) ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || zone.length !== width * height) return null;
  // Keep index conversion well within exact integer precision even for an
  // unusually translated or tiny-scale grid; otherwise use the prior path.
  const indexLimit = 2 ** 40;
  if (Math.max(Math.abs(gx / step), Math.abs(gy / step), width, height) > indexLimit) return null;
  // Conservative bounding ranges: the exact center-coordinate comparisons
  // below are authoritative, including cells on fractional boundaries.
  const boxes: { x0: number; x1: number; y0: number; y1: number }[] = [];
  let work = 0;
  const diamond = 1 + 2 * radius * (radius + 1);
  for (const edge of shape.edges) {
    if (![edge.minX, edge.minY, edge.maxX, edge.maxY].every(value =>
      Number.isFinite(value) && Math.abs(value / step) <= indexLimit)) return null;
    const x0 = Math.max(0, Math.floor((edge.minX - margin - gx) / step - 0.5) - 2);
    const x1 = Math.min(width - 1, Math.ceil((edge.maxX + margin - gx) / step - 0.5) + 2);
    const y0 = Math.max(0, Math.floor((edge.minY - margin - gy) / step - 0.5) - 2);
    const y1 = Math.min(height - 1, Math.ceil((edge.maxY + margin - gy) / step - 0.5) + 2);
    if (![x0,x1,y0,y1].every(Number.isSafeInteger)) return null;
    work += Math.max(0, x1 - x0 + 1) * Math.max(0, y1 - y0 + 1);
    // Dense polygons and wider searches retain the linear-time transform.
    if (work * diamond > zone.length * 1.5) return null;
    boxes.push({ x0, x1, y0, y1 });
  }
  if (boxes.length !== shape.polygon.length) return null;
  const marginSq = margin * margin;
  let excluded = 0;
  for (let e = 0; e < boxes.length; e++) {
    const { x0, x1, y0, y1 } = boxes[e];
    const eb = shape.edges[e], p0 = shape.polygon[e], p1 = shape.polygon[(e + 1) % boxes.length];
    for (let y = y0; y <= y1; y++) {
      const wy = gy + (y + 0.5) * step;
      if (wy + margin < eb.minY || wy - margin > eb.maxY) continue;
      const row = y * width;
      for (let x = x0; x <= x1; x++) {
        const i = row + x;
        if (zone[i] !== 1) continue;
        const wx = gx + (x + 0.5) * step;
        if (wx + margin < eb.minX || wx - margin > eb.maxX) continue;
        if (distancePointToSegmentSquared(wx, wy, p0.x, p0.y, p1.x, p1.y).distSq < marginSq &&
            hasOutsideWithin(grid, x, y, radius)) {
          zone[i] = 3;
          excluded++;
        }
      }
    }
  }
  return excluded;
}

function denseEdgeMargin(grid: Grid, shape: Shape, edgeDeadZone: number, maxDist: number): number {
  const { width, height, zone, step, x: gx0, y: gy0 } = grid;
  const edgeMarginSq = edgeDeadZone * edgeDeadZone;
  const polygon = shape.polygon;
  const edges = shape.edges;
  const edgeCount = polygon.length;
  let excluded = 0;
  // Fast 2-pass Manhattan distance transform to outside (zone === 0) cells.
  // Only the predicate dist <= maxDist is used. Saturating the transform
  // above this cutoff retains the same near-edge mask and halves scratch
  // memory for the usual small dead-zone; retain the old range otherwise.
  const compactDistance = maxDist < 255;
  const dist = compactDistance ? new Uint8Array(width * height) : new Uint16Array(width * height);
  const INF = compactDistance ? 255 : 65535;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      if (zone[i] === 0) {
        dist[i] = 0;
      } else {
        const top = y > 0 ? dist[i - width] : 0;
        const left = x > 0 ? dist[i - 1] : 0;
        const m = (top < left ? top : left) + 1;
        dist[i] = m < INF ? m : INF;
      }
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    const row = y * width;
    for (let x = width - 1; x >= 0; x--) {
      const i = row + x;
      const cur = dist[i];
      if (cur === 0) continue;
      const bot = y + 1 < height ? dist[i + width] : 0;
      const right = x + 1 < width ? dist[i + 1] : 0;
      const m = (bot < right ? bot : right) + 1;
      if (m < cur) dist[i] = m;
    }
  }

  // A row only needs edges whose expanded vertical bounds intersect it.
  // Reuse the list for its near-edge samples; the exact x/segment predicates
  // below still determine which cells are excluded.
  const rowEdges: number[] = [];
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const wy = gy0 + (y + 0.5) * step;
    rowEdges.length = 0;
    let rowEdgesReady = false;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      if (zone[i] !== 1 || dist[i] > maxDist) continue;
      if (!rowEdgesReady) {
        for (let e = 0; e < edgeCount; e++) {
          const eb = edges[e];
          if (wy + edgeDeadZone < eb.minY || wy - edgeDeadZone > eb.maxY) continue;
          rowEdges.push(e);
        }
        rowEdgesReady = true;
      }
      const wx = gx0 + (x + 0.5) * step;
      let hit = false;
      for (let j = 0; j < rowEdges.length; j++) {
        const e = rowEdges[j];
        const eb = edges[e];
        if (wx + edgeDeadZone < eb.minX || wx - edgeDeadZone > eb.maxX) continue;
        const p0 = polygon[e];
        const p1 = polygon[(e + 1) % edgeCount];
        if (distancePointToSegmentSquared(wx, wy, p0.x, p0.y, p1.x, p1.y).distSq < edgeMarginSq) {
          hit = true;
          break;
        }
      }
      if (hit) {
        zone[i] = 3;
        excluded++;
      }
    }
  }
  return excluded;
}

export function markUnreachableBoundary(grid: Grid, shape: Shape, spec: BoundarySpec): number {
  const { width, height, zone, step, x: gx0, y: gy0 } = grid;
  const edgeDeadZone = spec.edgeDeadZone;
  if (!(edgeDeadZone > 0) || width === 0 || height === 0) return 0;

  const maxDist = Math.ceil((edgeDeadZone / step) * Math.SQRT2) + 1;
  const polygon = shape.polygon;
  let excluded = sparseEdgeMargin(grid, shape, edgeDeadZone, maxDist) ??
    denseEdgeMargin(grid, shape, edgeDeadZone, maxDist);

  // Acute convex corner dead-zones: a hull of minimum thickness tMin cannot squeeze all the way into a sharp wedge.
  const sides = mergeCollinearSides(polygon);
  if (sides.length >= 3) {
    let area2 = 0;
    for (let i = 0; i < polygon.length; i++) {
      const p0 = polygon[i];
      const p1 = polygon[(i + 1) % polygon.length];
      area2 += p0.x * p1.y - p1.x * p0.y;
    }
    const orientation = area2 >= 0 ? 1 : -1;
    const tMin = spec.minCaliperWidth * spec.minScale;
    const maxCornerR = Math.min(edgeDeadZone * 4, Math.max(edgeDeadZone * 2, tMin * 0.8));

    for (let i = 0; i < sides.length; i++) {
      const prev = sides[(i + sides.length - 1) % sides.length];
      const curr = sides[i];
      const v = curr.a;

      // Cross product of directed edges tells whether the turn is convex relative to polygon winding.
      const cross = prev.dx * curr.dy - prev.dy * curr.dx;
      if (cross * orientation <= 0) continue;

      const u1x = -prev.dx / prev.len;
      const u1y = -prev.dy / prev.len;
      const u2x = curr.dx / curr.len;
      const u2y = curr.dy / curr.len;
      const dot = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y));
      const theta = Math.acos(dot);
      if (theta <= 0.05 || theta >= Math.PI / 2) continue;

      const halfSin = Math.sin(theta / 2);
      const tanTheta = Math.tan(theta);
      if (halfSin < 1e-6 || tanTheta < 1e-6) continue;

      const cornerR = Math.min(
        edgeDeadZone / halfSin + (tMin * 0.25) / tanTheta,
        maxCornerR
      );
      const cornerRSq = cornerR * cornerR;
      const combinedLimit = tMin * 0.5;

      const minX = Math.max(0, Math.floor((v.x - cornerR - gx0) / step));
      const maxX = Math.min(width - 1, Math.ceil((v.x + cornerR - gx0) / step));
      const minY = Math.max(0, Math.floor((v.y - cornerR - gy0) / step));
      const maxY = Math.min(height - 1, Math.ceil((v.y + cornerR - gy0) / step));

      for (let y = minY; y <= maxY; y++) {
        const wy = gy0 + (y + 0.5) * step;
        const row = y * width;
        for (let x = minX; x <= maxX; x++) {
          const idx = row + x;
          if (zone[idx] !== 1) continue;
          const wx = gx0 + (x + 0.5) * step;
          const dx = wx - v.x;
          const dy = wy - v.y;
          if (dx * dx + dy * dy >= cornerRSq) continue;
          const dPrev = Math.sqrt(distancePointToSegmentSquared(wx, wy, prev.a.x, prev.a.y, prev.b.x, prev.b.y).distSq);
          const dCurr = Math.sqrt(distancePointToSegmentSquared(wx, wy, curr.a.x, curr.a.y, curr.b.x, curr.b.y).distSq);
          if (dPrev + dCurr < combinedLimit) {
            zone[idx] = 3;
            excluded++;
          }
        }
      }
    }
  }

  grid.total = Math.max(0, grid.total - excluded);
  return excluded;
}
