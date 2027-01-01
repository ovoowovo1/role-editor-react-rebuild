import { ORIGINAL_DECO_MAX_SCALE, ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import type { DecorationLayer } from '../../../types/role';
import { createId, normalizeRotationDegrees, round } from '../../math';
import { isConvexHullStrictlyInsidePolygon, pointInPolygon, type Vec2 } from '../pinOutlineGeometry';
import type { Grid, Material, Pose, Shape, Sprite } from './types';

// Every proposal uses the actual editor precision from the start.
export function place(m: Material, at: Vec2, sx: number, sy: number, rad: number, pivot = m.core): Pose {
  const deg = normalizeRotationDegrees(rad);
  const cos = Math.cos((deg * Math.PI) / 180),
    sin = Math.sin((deg * Math.PI) / 180);
  sx = round(sx, 4);
  sy = round(sy, 4);
  return {
    m,
    sx,
    sy,
    deg,
    cos,
    sin,
    x: round(at.x - pivot.x * sx * cos + pivot.y * sy * sin, 3),
    y: round(at.y - pivot.x * sx * sin - pivot.y * sy * cos, 3)
  };
}
export function toWorld(p: Pose<Sprite>, q: Vec2): Vec2 {
  return { x: p.x + p.cos * p.sx * q.x - p.sin * p.sy * q.y, y: p.y + p.sin * p.sx * q.x + p.cos * p.sy * q.y };
}
const scratchHull: Vec2[] = [];
export function contained(p: Pose, shape: Shape): boolean {
  const a = Math.abs(p.sx),
    b = Math.abs(p.sy);
  if (
    !(Math.min(a, b) >= ORIGINAL_DECO_MIN_SCALE && Math.max(a, b) <= ORIGINAL_DECO_MAX_SCALE && a <= 5 * b && b <= 5 * a && Math.hypot(p.x, p.y) <= shape.range)
  )
    return false;
  const local = p.m.hull;
  const n = local.length;
  if (n < 3) return false;
  while (scratchHull.length < n) scratchHull.push({ x: 0, y: 0 });
  scratchHull.length = n;
  const { x, y, cos, sin, sx, sy } = p;
  for (let i = 0; i < n; i++) {
    const lx = local[i].x * sx;
    const ly = local[i].y * sy;
    const vx = x + (cos * lx - sin * ly);
    const vy = y + (sin * lx + cos * ly);
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !pointInPolygon(vx, vy, shape.polygon)) return false;
    scratchHull[i].x = vx;
    scratchHull[i].y = vy;
  }
  return isConvexHullStrictlyInsidePolygon(scratchHull, shape.polygon, shape.edges);
}
export function layer(p: Pose, index: number): DecorationLayer {
  const { id, code, label } = p.m.part;
  return {
    id: createId('black-v2'),
    assetId: id,
    code,
    name: `${label} #${index + 1}`,
    x: p.x,
    y: p.y,
    scaleX: p.sx,
    scaleY: p.sy,
    rotation: p.deg,
    visible: true,
    opacity: 1
  };
}

/** Sample straight RGBA as the editor atlas renderer does. Transparent taps beyond the frame are zero. */
export function sample(m: Sprite, x: number, y: number, out: Float64Array) {
  const { width: w, height: h, rgba } = m;
  const ix = Math.floor(x),
    iy = Math.floor(y);
  if (ix < -1 || iy < -1 || ix >= w || iy >= h) {
    out[3] = 0;
    return;
  }
  const tx = x - ix,
    ty = y - iy;
  const u = (1 - tx) * (1 - ty),
    v = tx * (1 - ty),
    s = (1 - tx) * ty,
    t = tx * ty;
  const i = (iy * w + ix) * 4,
    j = i + w * 4;
  // Pixi uploads premultiplied textures. Interpolate RGB times alpha, then
  // return straight RGB for the source-over compositor below.
  const a = ix >= 0 && iy >= 0 ? u * rgba[i + 3] : 0;
  const b = ix + 1 < w && iy >= 0 ? v * rgba[i + 7] : 0;
  const c = ix >= 0 && iy + 1 < h ? s * rgba[j + 3] : 0;
  const d = ix + 1 < w && iy + 1 < h ? t * rgba[j + 7] : 0;
  const alpha = a + b + c + d;
  out[3] = alpha;
  if (!alpha) {
    out[0] = out[1] = out[2] = 0;
    return;
  }
  for (let k = 0; k < 3; k++)
    out[k] = ((a ? a * rgba[i + k] : 0) + (b ? b * rgba[i + 4 + k] : 0) + (c ? c * rgba[j + k] : 0) + (d ? d * rgba[j + 4 + k] : 0)) / alpha;
}

// Screening visits only target pixels and may abort on false; regular compositing
// retains its unrestricted traversal even when a callback returns a value.
export function footprint(
  p: Pose<Sprite>,
  grid: Grid,
  visit: (i: number, rgba: Float64Array) => unknown,
  opaqueAbove?: Float32Array,
  alphaAbove?: Float32Array,
  screen = false
) {
  const { m, sx, sy, cos, sin } = p;
  const center = toWorld(p, { x: m.originX + m.width / 2, y: m.originY + m.height / 2 });
  const w = ((m.width + 1) * Math.abs(sx)) / 2,
    h = ((m.height + 1) * Math.abs(sy)) / 2;
  const rx = Math.abs(cos) * w + Math.abs(sin) * h,
    ry = Math.abs(sin) * w + Math.abs(cos) * h;
  const x0 = Math.max(0, Math.floor((center.x - rx - grid.x) / grid.step));
  const x1 = Math.min(grid.width, Math.ceil((center.x + rx - grid.x) / grid.step));
  const y0 = Math.max(0, Math.floor((center.y - ry - grid.y) / grid.step));
  const y1 = Math.min(grid.height, Math.ceil((center.y + ry - grid.y) / grid.step));
  const rgba = new Float64Array(4);
  for (let y = y0; y < y1; y++) {
    const dy = grid.y + (y + 0.5) * grid.step - p.y;
    for (let x = x0; x < x1; x++) {
      const i = y * grid.width + x;
      if ((screen && grid.zone[i] !== 1) || (opaqueAbove && opaqueAbove[i * 4 + 3] === 1) || alphaAbove?.[i] === 1) continue;
      const dx = grid.x + (x + 0.5) * grid.step - p.x;
      sample(m, (dx * cos + dy * sin) / sx - m.originX - 0.5, (dy * cos - dx * sin) / sy - m.originY - 0.5, rgba);
      if (rgba[3] > 1.02) {
        const accepted = visit(i, rgba);
        if (screen && accepted === false) return;
      }
    }
  }
}

/** The planner stores the base first. Reverse only when producing editor layers. */
export function composite(stack: readonly Pose[], g: Grid, dst = new Uint8Array(g.zone.length * 4)): Uint8Array {
  for (const pose of stack) {
    footprint(pose, g, (i, src) => {
      const off = i * 4,
        a = src[3] / 255,
        behind = (dst[off + 3] / 255) * (1 - a),
        alpha = a + behind;
      for (let c = 0; c < 3; c++) dst[off + c] = Math.round((src[c] * a + dst[off + c] * behind) / alpha);
      dst[off + 3] = Math.round(255 * alpha);
    });
  }
  return dst;
}
