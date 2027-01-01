import type { Vec2 } from '../pinOutlineGeometry';
import { contained, place } from './compositor';
import type { Material, Pose, Shape } from './types';

/** The compositor draws outer layers first. Grow them around a fixed
 * inner layer so the last, coloured tip stays in the pocket. */
export function spiralTrial(stack: readonly Pose[], shape: Shape, index: number): Pose[] | null {
  if (stack.length < 2) return null;
  const phase = (index * 0.61803398875) % 1;
  const end = index % 4 === 0 ? stack.length - 1 : 1 + Math.floor(phase * (stack.length - 1));
  const span = [8, 16, 32, stack.length][Math.floor(index / 4) % 4];
  const start = Math.max(0, end - span);
  const center = end === stack.length - 1 || index % 7 === 0 ? shape.focus : stack[end];
  const growth = [0.015, 0.04, 0.09, 0.19, 0.32][Math.floor(index / 16) % 5];
  const twist = growth * [0.2, -0.2, 0.7, -0.7, 1.5, -1.5][index % 6];
  // Alternate uniform growth with stretching along one local axis. This
  // lets a long strip reach a corner without widening its coloured tail.
  const axis = Math.floor(index / 80) % 4;
  const trial = stack.slice();
  for (let j = 0; j < end; j++) {
    const p = stack[j];
    const t = Math.min(1, (end - j) / (end - start));
    const angle = twist * t;
    const scale = (1 + growth) ** t;
    const sx = axis === 2 ? 1 : scale,
      sy = axis === 3 ? 1 : scale;
    const x = p.x - center.x,
      y = p.y - center.y;
    const u = (x * p.cos + y * p.sin) * sx;
    const v = (y * p.cos - x * p.sin) * sy;
    const dx = u * p.cos - v * p.sin,
      dy = u * p.sin + v * p.cos;
    const c = Math.cos(angle),
      s = Math.sin(angle);
    const at = { x: center.x + c * dx - s * dy, y: center.y + s * dx + c * dy };
    const q = place(p.m, at, p.sx * sx, p.sy * sy, (p.deg * Math.PI) / 180 + angle, { x: 0, y: 0 });
    if (!contained(q, shape)) return null;
    trial[j] = q;
  }
  return trial;
}

// Royal's white rim is curved. Three overlapping rims roughly enclose a disk.
// Fit the first revolution to the polygon, then wind the remaining layers
// towards the pocket. Always check the actual rounded poses, even on concave shapes.
export function royalSpiral(shape: Shape, m: Material, count: number, seed: number): Pose[] {
  const turn = (2 * Math.PI) / 3 + [0, -0.004, 0.008, -0.012][seed % 4];
  const phase = seed * 2.39996323;
  const offset = [1.5, 2, 1.75, 2.25][Math.floor(seed / 4) % 4];
  const ratio = [0.85, 0.9, 0.8, 0.875, 0.925][seed % 5];
  const poseAt = (j: number, size: number, width = size * ratio) => {
    const angle = phase + turn * j;
    const at = {
      x: shape.focus.x + size * offset * Math.cos(angle),
      y: shape.focus.y + size * offset * Math.sin(angle)
    };
    return place(m, at, width, size, angle - Math.PI / 2, { x: 0, y: 0 });
  };
  let lo = 0,
    hi = Math.min(5, shape.extent / 10);
  for (let step = 0; step < 10; step++) {
    const mid = (lo + hi) / 2;
    if ([0, 1, 2].every(j => contained(poseAt(j, mid), shape))) lo = mid;
    else hi = mid;
  }
  const decay = Math.min(0.024, Math.max(0.014, Math.log(Math.max(1, (lo * 10) / shape.radius)) / count));
  // At exactly 120 degrees the same arm returns every third layer.
  // Fit each arm separately, then blend back to the common inner radius.
  const arms = Array.from({ length: 3 }, (_, j) => {
    let depth = lo,
      width = lo * ratio;
    if (seed % 4 === 0 && seed > 0) {
      for (const step of [0.4, 0.2, 0.1, 0.05, 0.025]) {
        if (contained(poseAt(j, depth + lo * step, width), shape)) depth += lo * step;
        if (contained(poseAt(j, depth, width + lo * step), shape)) width += lo * step;
      }
    }
    return { depth, width };
  });
  const stack: Pose[] = [];
  for (let j = 0; j < count; j++) {
    const arm = arms[j % 3];
    const factor = Math.exp(-decay * j);
    const blend = 1 - j / count;
    const pose = poseAt(j, (lo + (arm.depth - lo) * blend) * factor, (lo * ratio + (arm.width - lo * ratio) * blend) * factor);
    if (!contained(pose, shape)) return [];
    stack.push(pose);
  }
  return stack;
}

export function shouldUseTightThirdSeed(shape: Pick<Shape, 'radius' | 'extent' | 'foci'>, threshold: number, concentrateCyan: boolean) {
  return concentrateCyan && threshold <= 4 && (shape.foci?.length || 1) === 1 && shape.radius > 0 && shape.radius <= shape.extent * 0.075;
}

/** Mean of the authored target pins, used consistently in the sweep and pocket gates. */
export function whitePolygonMean(polygon: readonly Vec2[]): Vec2 {
  let x = 0;
  let y = 0;
  for (const p of polygon) {
    x += p.x;
    y += p.y;
  }
  return { x: x / Math.max(1, polygon.length), y: y / Math.max(1, polygon.length) };
}

/** Rotation-invariant narrow-pocket test: area relative to its largest
 * inscribed disk. A square or circular pocket needs no special seed. */
export function hasNarrowWhitePocket(shape: Pick<Shape, 'dump' | 'radius'>, minDiskRatio = 2) {
  if (!(shape.radius > 0) || shape.dump.length < 3) return false;
  const twiceArea = shape.dump.reduce((sum, p, index) => {
    const q = shape.dump[(index + 1) % shape.dump.length];
    return sum + p.x * q.y - p.y * q.x;
  }, 0);
  return Math.abs(twiceArea) / 2 >= minDiskRatio * Math.PI * shape.radius ** 2;
}

export function isNearCentralWhitePocket(shape: Pick<Shape, 'polygon' | 'focus' | 'extent'>, center = whitePolygonMean(shape.polygon)) {
  return Math.hypot(shape.focus.x - center.x, shape.focus.y - center.y) <= shape.extent * 0.2;
}

/**
 * Resolve the premultiplied cyan limit outside the dump zone (matches Rust WASM `bf_validate_white`).
 * 0/false = disabled; 1/true = tolerance-linked default (36 at threshold=16); >=2 = explicit byte cap.
 */
export function resolveMaxOutsideCyan(threshold: number, concentrateCyan: boolean | number): number {
  const mode = typeof concentrateCyan === 'number' ? Math.trunc(concentrateCyan) : concentrateCyan ? 1 : 0;
  if (mode <= 0) return 0;
  if (mode === 1) return Math.max(28, Math.floor((Math.trunc(threshold) * 9 + 2) / 4));
  return mode;
}

export interface WhiteMaterialSpec {
  contour?: WhiteContour;
  third: boolean;
  pivot: Vec2;
  /** Length of the non-white body extending forward along the sweep axis (local scale units). */
  bodyDepth: number;
  /** Effective length of the white leading edge perpendicular to the sweep axis. */
  effectiveLen: number;
  /** Tolerance-adaptive base step ratio along the sweep axis. */
  baseGap: number;
  taper?: number;
}

export interface WhiteContour {
  center: Vec2;
  slope: number;
  width: number;
  height: number;
}

// Slide the lower part of a stack as one piece. Only the overlap at the
// chosen join changes; every pair below it keeps its relative placement.
export function slideWhiteEdge(stack: readonly Pose[], shape: Shape, rim: WhiteContour, index: number) {
  if (stack.length < 2) return null;
  const cut = 1 + Math.floor(((index * 0.61803398875) % 1) * (stack.length - 1));
  const p = stack[cut];
  const angle = Math.atan((rim.slope * p.sx) / p.sy);
  const nx = p.cos * Math.cos(angle) + p.sin * Math.sin(angle);
  const ny = p.sin * Math.cos(angle) - p.cos * Math.sin(angle);
  const step = rim.width * Math.abs(p.sx) * [0.025, 0.06, 0.12, 0.22][index % 4];
  const side = [0, 0.5, -0.5, 1, -1][index % 5];
  const dx = Math.round((-nx - side * ny) * step * 1000) / 1000;
  const dy = Math.round((-ny + side * nx) * step * 1000) / 1000;
  const result = stack.slice();
  for (let j = 0; j < cut; j++) {
    const q = stack[j];
    const next = { ...q, x: Math.round((q.x + dx) * 1000) / 1000, y: Math.round((q.y + dy) * 1000) / 1000 };
    if (!contained(next, shape)) return null;
    result[j] = next;
  }
  return result;
}

// Fit x(y) to the white rim. Weight partially transparent texels by their
// opacity so a pale fringe doesn't count as a full pixel of overlap.
export function measureWhiteContour(m: Material, threshold: number): WhiteContour | undefined {
  let weight = 0,
    x = 0,
    y = 0,
    xy = 0,
    yy = 0,
    rows = 0;
  let top = m.height,
    bottom = -1;
  for (let j = 0; j < m.height; j++) {
    let mass = 0;
    for (let i = 0; i < m.width; i++) {
      const k = (j * m.width + i) * 4;
      if (Math.min(m.rgba[k], m.rgba[k + 1], m.rgba[k + 2]) < 255 - threshold) continue;
      const a = m.rgba[k + 3] / 255;
      const u = m.originX + i + 0.5,
        v = m.originY + j + 0.5;
      mass += a;
      x += u * a;
      y += v * a;
      xy += u * v * a;
      yy += v * v * a;
    }
    if (mass) {
      top = Math.min(top, j);
      bottom = j;
      rows++;
    }
    weight += mass;
  }
  if (rows < 2) return;
  return {
    center: { x: x / weight, y: y / weight },
    slope: (xy - (x * y) / weight) / (yy - (y * y) / weight),
    width: weight / rows,
    height: bottom - top + 1
  };
}

export function whiteSpec(third: boolean, threshold: number): WhiteMaterialSpec {
  if (third) {
    return {
      third: true,
      pivot: { x: -5.4, y: 0 },
      bodyDepth: 11.4,
      effectiveLen: 19.6,
      // At threshold=16 this yields ~0.421: combined with tapered slope-seal, eliminates cyan side lines (maxC <= 24).
      baseGap: Math.max(0.32, Math.min(0.46, 0.28 + 0.0088 * threshold))
    };
  }
  return {
    third: false,
    pivot: { x: 0, y: 7.5 },
    bodyDepth: 14.2,
    // Hull width of royal_deco_47 is ~20px; keeping effectiveLen=16.5 lets stamps pass contained() cleanly.
    effectiveLen: 16.5,
    // Tighter step keeps row-14 white rim pure (invHi <= threshold) instead of blending cream.
    baseGap: Math.max(0.42, Math.min(0.6, 0.39 + 0.008 * threshold))
  };
}
