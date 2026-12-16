import type { BlackAreaFillDraft } from '../../../types/blackAreaFill';
import { validateDumpInsideTarget } from '../blackAreaFillGeometry';
import { buildEdgeBboxes, distancePointToSegmentSquared, pointInPolygon, samplePinOutlineBoundary, type Vec2 } from '../pinOutlineGeometry';
import type { Grid, Shape } from './types';

function bounds(poly: readonly Vec2[]) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const p of poly) {
    left = Math.min(left, p.x); top = Math.min(top, p.y);
    right = Math.max(right, p.x); bottom = Math.max(bottom, p.y);
  }
  return { left, top, right, bottom, extent: Math.max(right - left, bottom - top) };
}

// Scanline rasterization, snapped to world coordinates rather than the bounding box.
export function makeGrid(polygon: readonly Vec2[], dump: readonly Vec2[], step: number): Grid {
  const b = bounds(polygon);
  const x = (Math.floor(b.left / step) - 2) * step;
  const y = (Math.floor(b.top / step) - 2) * step;
  const width = Math.ceil((b.right - x) / step) + 2;
  const height = Math.ceil((b.bottom - y) / step) + 2;
  const zone = new Uint8Array(width * height);
  for (const poly of [polygon, dump]) {
    for (let row = 0; row < height; row++) {
      const wy = y + (row + 0.5) * step;
      const cuts: number[] = [];
      for (let i = 0; i < poly.length; i++) {
        const p = poly[i], q = poly[(i + 1) % poly.length];
        if ((p.y > wy) !== (q.y > wy)) cuts.push(p.x + (q.x - p.x) * (wy - p.y) / (q.y - p.y));
      }
      cuts.sort((a,b) => a - b);
      for (let i = 1; i < cuts.length; i += 2) {
        zone.fill(poly === polygon ? 1 : 2, row * width + Math.ceil((cuts[i-1] - x) / step - 0.5),
          row * width + Math.ceil((cuts[i] - x) / step - 0.5));
      }
    }
  }
  return { x, y, width, height, zone, step, total: zone.reduce((n,z) => n + Number(z === 1), 0) };
}

function clearance(p: Vec2, poly: readonly Vec2[]) {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    d = Math.min(d, distancePointToSegmentSquared(p.x, p.y, a.x, a.y, b.x, b.y).distSq);
  }
  return Math.sqrt(d);
}

// Keep the terminal pocket continuous: even a sub-grid orange zone can accept a core.
function pole(poly: readonly Vec2[]) {
  const b = bounds(poly);
  let focus = poly[0], radius = 0;
  for (let pass = 0; pass < 4; pass++) {
    const span = b.extent / 4 ** pass;
    const cx = pass ? focus.x : (b.left + b.right) / 2;
    const cy = pass ? focus.y : (b.top + b.bottom) / 2;
    for (let i = -8; i <= 8; i++) for (let j = -8; j <= 8; j++) {
      const p = { x: cx + i * span / 16, y: cy + j * span / 16 };
      if (!pointInPolygon(p.x, p.y, poly)) continue;
      const r = clearance(p, poly);
      if (r > radius) { focus = p; radius = r; }
    }
  }
  return { focus, radius };
}

export function analyzeShape(draft: BlackAreaFillDraft, range: number): Shape | null {
  const check = validateDumpInsideTarget(draft.target, draft.dump, 0.5);
  const target = samplePinOutlineBoundary(draft.target, 0.5);
  const pocket = samplePinOutlineBoundary(draft.dump, 0.5);
  if (!check.isContained || target.hasSelfIntersection || pocket.hasSelfIntersection) return null;
  const polygon = target.polygon, dump = pocket.polygon;
  const { extent } = bounds(polygon);
  if (!(extent > 0 && Number.isFinite(extent)) || !(pocket.signedArea > 0)) return null;
  const grid = makeGrid(polygon, dump, extent / 112);
  if (!grid.total) return null;
  const distance = new Float32Array(grid.zone.length);
  for (let i = 0; i < distance.length; i++) if (grid.zone[i]) {
    distance[i] = clearance(cell(grid, i), polygon);
  }
  const outline: Shape['outline'] = [];
  const stride = target.perimeter / 96;
  let next = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i+1)%polygon.length], prev = polygon[(i+polygon.length-1)%polygon.length];
    const angle = Math.atan2(b.y-a.y,b.x-a.x);
    const turn = angle - Math.atan2(a.y-prev.y,a.x-prev.x);
    const len = Math.hypot(b.y-a.y,b.x-a.x);
    for (; next < len; next += stride) {
      outline.push({ point: {x:a.x + next*Math.cos(angle), y:a.y + next*Math.sin(angle)}, angle,
        bend: next < stride ? Math.atan2(Math.sin(turn), Math.cos(turn)) : 0 });
    }
    next -= len;
  }
  return { polygon, edges: buildEdgeBboxes(polygon), dump, ...pole(dump), outline, grid, distance, extent, range };
}

export function cell(g: Grid, i: number): Vec2 {
  return { x:g.x + (i % g.width + 0.5)*g.step, y:g.y + (Math.floor(i/g.width) + 0.5)*g.step };
}
