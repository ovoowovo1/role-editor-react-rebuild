import { getDumpDrafts, type BlackAreaFillDraft } from '../../../types/blackAreaFill';
import { validateDumpsInsideTarget } from '../blackAreaFillGeometry';
import { buildEdgeBboxes, distancePointToSegmentSquared, pointInPolygon, samplePinOutlineBoundary, type Vec2 } from '../pinOutlineGeometry';
import type { Grid, Shape } from './types';

function bounds(poly: readonly Vec2[]) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const p of poly) {
    left = Math.min(left, p.x);
    top = Math.min(top, p.y);
    right = Math.max(right, p.x);
    bottom = Math.max(bottom, p.y);
  }
  return { left, top, right, bottom, extent: Math.max(right - left, bottom - top) };
}

function isMultiPoly(input: readonly Vec2[] | readonly (readonly Vec2[])[]): input is readonly (readonly Vec2[])[] {
  return input.length > 0 && Array.isArray(input[0]);
}

// Scanline rasterization, snapped to world coordinates rather than the bounding box.
export function makeGrid(polygon: readonly Vec2[], dump: readonly Vec2[] | readonly (readonly Vec2[])[], step: number): Grid {
  const dumpPolys: readonly (readonly Vec2[])[] = isMultiPoly(dump) ? dump : dump.length ? [dump] : [];
  const b = bounds(polygon);
  const x = (Math.floor(b.left / step) - 2) * step;
  const y = (Math.floor(b.top / step) - 2) * step;
  const width = Math.ceil((b.right - x) / step) + 2;
  const height = Math.ceil((b.bottom - y) / step) + 2;
  const zone = new Uint8Array(width * height);
  const fillPoly = (poly: readonly Vec2[], value: 1 | 2) => {
    const cuts: number[] = [];
    for (let row = 0; row < height; row++) {
      const wy = y + (row + 0.5) * step;
      cuts.length = 0;
      for (let i = 0; i < poly.length; i++) {
        const p = poly[i],
          q = poly[(i + 1) % poly.length];
        if (p.y > wy !== q.y > wy) cuts.push(p.x + ((q.x - p.x) * (wy - p.y)) / (q.y - p.y));
      }
      cuts.sort((a, b) => a - b);
      for (let i = 1; i < cuts.length; i += 2) {
        zone.fill(value, row * width + Math.ceil((cuts[i - 1] - x) / step - 0.5), row * width + Math.ceil((cuts[i] - x) / step - 0.5));
      }
    }
  };
  fillPoly(polygon, 1);
  for (const poly of dumpPolys) {
    if (poly.length >= 3) fillPoly(poly, 2);
  }
  let total = 0;
  for (let i = 0; i < zone.length; i++) if (zone[i] === 1) total++;
  return { x, y, width, height, zone, step, total };
}

function clearance(p: Vec2, poly: readonly Vec2[]) {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length];
    d = Math.min(d, distancePointToSegmentSquared(p.x, p.y, a.x, a.y, b.x, b.y).distSq);
  }
  return Math.sqrt(d);
}

// Keep the terminal pocket continuous: even a sub-grid orange zone can accept a core.
function pole(poly: readonly Vec2[]) {
  const b = bounds(poly);
  let focus = poly[0],
    radius = 0;
  for (let pass = 0; pass < 4; pass++) {
    const span = b.extent / 4 ** pass;
    const cx = pass ? focus.x : (b.left + b.right) / 2;
    const cy = pass ? focus.y : (b.top + b.bottom) / 2;
    for (let i = -8; i <= 8; i++)
      for (let j = -8; j <= 8; j++) {
        const p = { x: cx + (i * span) / 16, y: cy + (j * span) / 16 };
        if (!pointInPolygon(p.x, p.y, poly)) continue;
        const r = clearance(p, poly);
        if (r > radius) {
          focus = p;
          radius = r;
        }
      }
  }
  return { focus, radius };
}

export function nearestPocket<T extends Pick<Shape, 'focus' | 'foci'>>(p: Vec2, shape: T) {
  const foci = shape.foci;
  if (!foci?.length) return shape;
  let best = foci[0];
  let bestDistSq = (p.x - best.focus.x) ** 2 + (p.y - best.focus.y) ** 2;
  for (let i = 1; i < foci.length; i++) {
    const f = foci[i].focus;
    const dSq = (p.x - f.x) ** 2 + (p.y - f.y) ** 2;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      best = foci[i];
    }
  }
  return best;
}

export function nearestFocus(p: Vec2, shape: Pick<Shape, 'focus' | 'foci'>): Vec2 {
  return nearestPocket(p, shape).focus;
}

export function analyzeShape(draft: BlackAreaFillDraft, range: number): Shape | null {
  const dumpDrafts = getDumpDrafts(draft);
  const check = validateDumpsInsideTarget(draft.target, dumpDrafts, 0.5);
  const target = samplePinOutlineBoundary(draft.target, 0.5);
  if (!check.isContained || target.hasSelfIntersection) return null;
  const dumpPolys: Vec2[][] = [];
  for (const d of dumpDrafts) {
    if (d.pins.length === 0) continue;
    const pocket = samplePinOutlineBoundary(d, 0.5);
    if (pocket.hasSelfIntersection || !(pocket.signedArea > 0)) return null;
    dumpPolys.push(pocket.polygon);
  }
  if (dumpPolys.length === 0) return null;
  const polygon = target.polygon;
  const { extent } = bounds(polygon);
  if (!(extent > 0 && Number.isFinite(extent))) return null;
  const ranked = dumpPolys.map(poly => ({ poly, ...pole(poly) })).sort((a, b) => b.radius - a.radius);
  const dump = ranked[0].poly;
  const foci = ranked.map(r => ({ focus: r.focus, radius: r.radius }));
  const grid = makeGrid(polygon, dumpPolys, extent / 112);
  if (!grid.total) return null;
  const distance = new Float32Array(grid.zone.length);
  for (let i = 0; i < distance.length; i++)
    if (grid.zone[i]) {
      distance[i] = clearance(cell(grid, i), polygon);
    }
  const outline: Shape['outline'] = [];
  const stride = target.perimeter / 96;
  let next = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i],
      b = polygon[(i + 1) % polygon.length],
      prev = polygon[(i + polygon.length - 1) % polygon.length];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const turn = angle - Math.atan2(a.y - prev.y, a.x - prev.x);
    const len = Math.hypot(b.y - a.y, b.x - a.x);
    for (; next < len; next += stride) {
      outline.push({
        point: { x: a.x + next * Math.cos(angle), y: a.y + next * Math.sin(angle) },
        angle,
        bend: next < stride ? Math.atan2(Math.sin(turn), Math.cos(turn)) : 0
      });
    }
    next -= len;
  }
  return {
    polygon,
    edges: buildEdgeBboxes(polygon),
    dump,
    dumps: dumpPolys,
    foci,
    focus: ranked[0].focus,
    radius: ranked[0].radius,
    outline,
    grid,
    distance,
    extent,
    range
  };
}

export function cell(g: Grid, i: number): Vec2 {
  return { x: g.x + ((i % g.width) + 0.5) * g.step, y: g.y + (Math.floor(i / g.width) + 0.5) * g.step };
}
