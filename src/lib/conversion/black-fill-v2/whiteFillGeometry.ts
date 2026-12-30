import { composite, contained, footprint, place, toWorld } from './compositor';
import { buildSinkMaskWasm, evalBlockUnderCurWasm, findSinkRectsWasm, splitConnectedMaskWasm } from './wasmKernel';
import { distancePointToSegmentSquared, type Vec2 } from '../pinOutlineGeometry';
import type { Grid, Material, Pose, Shape } from './types';

const LEAK_MIN_ALPHA = 24;
const LEAK_BRIGHTNESS_PAD = 8;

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
    const scale = Math.pow(1 + growth, t);
    const sx = axis === 2 ? 1 : scale, sy = axis === 3 ? 1 : scale;
    const x = p.x - center.x, y = p.y - center.y;
    const u = (x * p.cos + y * p.sin) * sx;
    const v = (y * p.cos - x * p.sin) * sy;
    const dx = u * p.cos - v * p.sin, dy = u * p.sin + v * p.cos;
    const c = Math.cos(angle), s = Math.sin(angle);
    const at = { x: center.x + c * dx - s * dy, y: center.y + s * dx + c * dy };
    const q = place(p.m, at, p.sx * sx, p.sy * sy, p.deg * Math.PI / 180 + angle, {x:0,y:0});
    if (!contained(q, shape)) return null;
    trial[j] = q;
  }
  return trial;
}

// Royal's white rim is curved. Three overlapping rims roughly enclose a disk.
// Fit the first revolution to the polygon, then wind the remaining layers
// towards the pocket. Always check the actual rounded poses, even on concave shapes.
export function royalSpiral(shape: Shape, m: Material, count: number, seed: number): Pose[] {
  const turn = 2 * Math.PI / 3 + [0, -0.004, 0.008, -0.012][seed % 4];
  const phase = seed * 2.39996323;
  const offset = [1.5, 2, 1.75, 2.25][Math.floor(seed / 4) % 4];
  const ratio = [0.85, 0.9, 0.8, 0.875, 0.925][seed % 5];
  const poseAt = (j: number, size: number, width = size * ratio) => {
    const angle = phase + turn * j;
    const at = {
      x: shape.focus.x + size * offset * Math.cos(angle),
      y: shape.focus.y + size * offset * Math.sin(angle),
    };
    return place(m, at, width, size, angle - Math.PI / 2, {x:0,y:0});
  };
  let lo = 0, hi = Math.min(5, shape.extent / 10);
  for (let step = 0; step < 10; step++) {
    const mid = (lo + hi) / 2;
    if ([0,1,2].every(j => contained(poseAt(j, mid), shape))) lo = mid;
    else hi = mid;
  }
  const decay = Math.min(0.024, Math.max(0.014, Math.log(Math.max(1, lo * 10 / shape.radius)) / count));
  // At exactly 120 degrees the same arm returns every third layer.
  // Fit each arm separately, then blend back to the common inner radius.
  const arms = Array.from({length:3}, (_, j) => {
    let depth = lo, width = lo * ratio;
    if (seed % 4 === 0 && seed > 0) {
      for (const step of [0.4, 0.2, 0.1, 0.05, 0.025]) {
        if (contained(poseAt(j, depth + lo * step, width), shape)) depth += lo * step;
        if (contained(poseAt(j, depth, width + lo * step), shape)) width += lo * step;
      }
    }
    return {depth, width};
  });
  const stack: Pose[] = [];
  for (let j = 0; j < count; j++) {
    const arm = arms[j % 3];
    const factor = Math.exp(-decay * j);
    const blend = 1 - j / count;
    const pose = poseAt(j, (lo + (arm.depth - lo) * blend) * factor,
      (lo * ratio + (arm.width - lo * ratio) * blend) * factor);
    if (!contained(pose, shape)) return [];
    stack.push(pose);
  }
  return stack;
}

export function shouldUseTightThirdSeed(shape: Pick<Shape, 'radius' | 'extent' | 'foci'>, threshold: number, concentrateCyan: boolean) {
  return concentrateCyan && threshold <= 4 && (shape.foci?.length || 1) === 1 &&
    shape.radius > 0 && shape.radius <= shape.extent * 0.075;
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
  const angle = Math.atan(rim.slope * p.sx / p.sy);
  const nx = p.cos * Math.cos(angle) + p.sin * Math.sin(angle);
  const ny = p.sin * Math.cos(angle) - p.cos * Math.sin(angle);
  const step = rim.width * Math.abs(p.sx) * [0.025, 0.06, 0.12, 0.22][index % 4];
  const side = [0, 0.5, -0.5, 1, -1][index % 5];
  const dx = Math.round((-nx - side * ny) * step * 1000) / 1000;
  const dy = Math.round((-ny + side * nx) * step * 1000) / 1000;
  const result = stack.slice();
  for (let j = 0; j < cut; j++) {
    const q = stack[j];
    const next = {...q, x: Math.round((q.x + dx) * 1000) / 1000, y: Math.round((q.y + dy) * 1000) / 1000};
    if (!contained(next, shape)) return null;
    result[j] = next;
  }
  return result;
}

// Fit x(y) to the white rim. Weight partially transparent texels by their
// opacity so a pale fringe doesn't count as a full pixel of overlap.
export function measureWhiteContour(m: Material, threshold: number): WhiteContour | undefined {
  let weight = 0, x = 0, y = 0, xy = 0, yy = 0, rows = 0;
  let top = m.height, bottom = -1;
  for (let j = 0; j < m.height; j++) {
    let mass = 0;
    for (let i = 0; i < m.width; i++) {
      const k = (j * m.width + i) * 4;
      if (Math.min(m.rgba[k], m.rgba[k+1], m.rgba[k+2]) < 255 - threshold) continue;
      const a = m.rgba[k+3] / 255;
      const u = m.originX + i + 0.5, v = m.originY + j + 0.5;
      mass += a;
      x += u * a; y += v * a; xy += u * v * a; yy += v * v * a;
    }
    if (mass) { top = Math.min(top, j); bottom = j; rows++; }
    weight += mass;
  }
  if (rows < 2) return;
  return {center: {x: x / weight, y: y / weight}, slope: (xy - x*y/weight)/(yy - y*y/weight),
    width: weight / rows, height: bottom - top + 1};
}

export function whiteSpec(third: boolean, threshold: number): WhiteMaterialSpec {
  if (third) {
    return {
      third: true,
      pivot: { x: -5.4, y: 0 },
      bodyDepth: 11.4,
      effectiveLen: 19.6,
      // At threshold=16 this yields ~0.421: combined with tapered slope-seal, eliminates cyan side lines (maxC <= 24).
      baseGap: Math.max(0.32, Math.min(0.46, 0.28 + 0.0088 * threshold)),
    };
  }
  return {
    third: false,
    pivot: { x: 0, y: 7.5 },
    bodyDepth: 14.2,
    // Hull width of royal_deco_47 is ~20px; keeping effectiveLen=16.5 lets stamps pass contained() cleanly.
    effectiveLen: 16.5,
    // Tighter step keeps row-14 white rim pure (invHi <= threshold) instead of blending cream.
    baseGap: Math.max(0.42, Math.min(0.6, 0.39 + 0.008 * threshold)),
  };
}

export interface SinkRect {
  uNear: number;
  uFar: number;
  vLo: number;
  vHi: number;
  width: number;
  depth: number;
  area: number;
  red: number;
}

/**
 * Build a safe-sink mask: dump zone OR solid opaque white (WHITE_BIT set, EXPOSED_BIT clear),
 * with 1-cell morphological closing so single-pixel interior seams don't split the sink.
 */
export function buildSinkMask(grid: Grid, mask: Uint8Array | null): Uint8Array {
  const { zone, width, height } = grid;
  const wasmOut = buildSinkMaskWasm(zone, mask, width, height);
  if (wasmOut) return wasmOut;
  const n = zone.length;
  const raw = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (zone[i] === 2 || (mask && zone[i] === 1 && (mask[i] & 1) !== 0 && (mask[i] & 2) === 0)) {
      raw[i] = 1;
    }
  }
  if (!mask) return raw;
  const sink = raw.slice();
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      if (sink[i] || zone[i] !== 1) continue;
      if ((raw[i - 1] && raw[i + 1]) || (raw[i - width] && raw[i + width])) {
        sink[i] = 1;
      }
    }
  }
  return sink;
}

// Four-neighbour components. Store sparse indices so many tiny pockets
// never allocate a full grid per component.
export function splitConnectedMask(grid: Grid, sink: Uint8Array): number[][] {
  const wasmOut = splitConnectedMaskWasm(grid.width, grid.height, sink);
  if (wasmOut) return wasmOut;
  const remaining = sink.slice();
  const components: number[][] = [];
  const width = grid.width;
  for (let i = 0; i < remaining.length; i++) {
    if (!remaining[i]) continue;
    const queue = [i];
    remaining[i] = 0;
    const visit = (j: number) => {
      if (remaining[j]) {
        remaining[j] = 0;
        queue.push(j);
      }
    };
    for (let k = 0; k < queue.length; k++) {
      const j = queue[k];
      if (j % width) visit(j - 1);
      if (j % width < width - 1) visit(j + 1);
      visit(j - width);
      visit(j + width);
    }
    components.push(queue);
  }
  return components;
}

export function findPerPocketSinkRects(
  grid: Grid, sink: Uint8Array, cells: Uint8Array | null, angle: number,
  components = cells ? [] : splitConnectedMask(grid, sink),
): SinkRect[] {
  if (cells || components.length < 2) return findSinkRects(grid, sink, cells, angle);
  const mask = new Uint8Array(sink.length);
  const first: SinkRect[] = [];
  const rest: SinkRect[] = [];
  for (const indices of components) {
    if (indices.length < 2) continue;
    for (const i of indices) mask[i] = 1;
    const [best, ...others] = findSinkRects(grid, mask, null, angle);
    if (best) first.push(best);
    rest.push(...others);
    for (const i of indices) mask[i] = 0;
  }
  return first.concat(rest);
}

/**
 * Project the safe sink along `angle` (`u = x*c + y*s`, `v = y*c - x*s`) and return up to
 * 3 strong inscribed rectangles: max area, max width (depth >= 1.5), and max uncovered red behind.
 */
export function findSinkRects(
  grid: Grid,
  sink: Uint8Array,
  cells: Uint8Array | null,
  angle: number,
): SinkRect[] {
  const { width, height, x: gx0, y: gy0, step, zone } = grid;
  const wasmOut = findSinkRectsWasm(width, height, gx0, gy0, step, zone, sink, cells, angle);
  if (wasmOut) return wasmOut;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const ptsU: number[] = [];
  const ptsV: number[] = [];
  const gapU: number[] = [];
  const gapV: number[] = [];
  let vMin = Infinity;
  let vMax = -Infinity;

  for (let y = 0; y < height; y++) {
    const wy = gy0 + (y + 0.5) * step;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      if (sink[i]) {
        const wx = gx0 + (x + 0.5) * step;
        const u = wx * c + wy * s;
        const v = wy * c - wx * s;
        ptsU.push(u);
        ptsV.push(v);
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      } else if (cells ? cells[i] === 1 : zone[i] === 1) {
        const wx = gx0 + (x + 0.5) * step;
        gapU.push(wx * c + wy * s);
        gapV.push(wy * c - wx * s);
      }
    }
  }

  if (ptsU.length < 2) return [];
  const bins = Math.min(48, Math.max(1, Math.floor((vMax - vMin) / (step * 1.4))));
  const dv = Math.max(step, (vMax - vMin) / bins);
  const uLo = new Float64Array(bins).fill(Infinity);
  const uHi = new Float64Array(bins).fill(-Infinity);
  const cnt = new Uint32Array(bins);
  const redBehind = new Uint32Array(bins);

  for (let i = 0; i < ptsU.length; i++) {
    const b = Math.min(bins - 1, Math.max(0, Math.floor((ptsV[i] - vMin) / dv)));
    const u = ptsU[i];
    if (u < uLo[b]) uLo[b] = u;
    if (u > uHi[b]) uHi[b] = u;
    cnt[b] += 1;
  }

  for (let i = 0; i < gapU.length; i++) {
    const b = Math.floor((gapV[i] - vMin) / dv);
    if (b >= 0 && b < bins && cnt[b] && gapU[i] < uLo[b]) {
      redBehind[b] += 1;
    }
  }

  let bestArea: SinkRect | null = null;
  let bestWide: SinkRect | null = null;
  let bestRed: SinkRect | null = null;

  for (let i = 0; i < bins; i++) {
    if (!cnt[i]) continue;
    let lo = uLo[i];
    let hi = uHi[i];
    let red = 0;
    for (let j = i; j < bins; j++) {
      if (!cnt[j]) break;
      if (uLo[j] > lo) lo = uLo[j];
      if (uHi[j] < hi) hi = uHi[j];
      red += redBehind[j];
      const depth = hi - lo;
      if (depth < 0.8) break;
      const w = (j - i + 1) * dv;
      const area = w * depth;
      const r: SinkRect = {
        uNear: lo,
        uFar: hi,
        vLo: vMin + i * dv,
        vHi: vMin + (j + 1) * dv,
        width: w,
        depth,
        area,
        red,
      };
      if (!bestArea || area > bestArea.area) bestArea = r;
      if (depth >= 1.5 && (!bestWide || w > bestWide.width)) bestWide = r;
      if (red > 0 && (!bestRed || red * Math.sqrt(depth) > bestRed.red * Math.sqrt(bestRed.depth))) bestRed = r;
    }
  }

  const out: SinkRect[] = [];
  if (bestArea) out.push(bestArea);
  if (bestWide && bestWide !== bestArea) out.push(bestWide);
  if (bestRed && bestRed !== bestArea && bestRed !== bestWide) out.push(bestRed);
  return out;
}

export interface GapCluster {
  count: number;
  cx: number;
  cy: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * Extract distinct uncovered red lobe centers (`cells === 1`) by eroding thin 1-cell border
 * bridges before connected-component extraction, so top & bottom lobes connected only by a
 * hairline perimeter rim are separated cleanly.
 */
export function extractGapClusters(
  grid: Grid,
  cells: Uint8Array | null,
  maxClusters = 5,
): GapCluster[] {
  const { width, height, x: gx0, y: gy0, step, zone } = grid;
  const n = zone.length;
  const raw = new Uint8Array(n);
  let rawCount = 0;
  for (let i = 0; i < n; i++) {
    if (cells ? cells[i] === 1 : zone[i] === 1) {
      raw[i] = 1;
      rawCount++;
    }
  }
  if (rawCount < 6) return [];

  // 1-cell erosion breaks 1-2px perimeter bridges between distinct lobes (e.g., top & bottom of D-shape).
  const eroded = new Uint8Array(n);
  let erodedCount = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      if (raw[i] && raw[i - 1] && raw[i + 1] && raw[i - width] && raw[i + width]) {
        eroded[i] = 1;
        erodedCount++;
      }
    }
  }
  const src = erodedCount >= 12 ? eroded : raw;

  const visited = new Uint8Array(n);
  const queue: number[] = [];
  const clusters: GapCluster[] = [];

  for (let i = 0; i < n; i++) {
    if (visited[i] || !src[i]) continue;
    visited[i] = 1;
    queue.length = 0;
    queue.push(i);
    let head = 0;
    let sumX = 0;
    let sumY = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    while (head < queue.length) {
      const idx = queue[head++];
      const gy = Math.floor(idx / width);
      const gx = idx - gy * width;
      const wx = gx0 + (gx + 0.5) * step;
      const wy = gy0 + (gy + 0.5) * step;
      sumX += wx;
      sumY += wy;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy;
      if (wy > maxY) maxY = wy;

      if (gx > 0 && !visited[idx - 1] && src[idx - 1]) {
        visited[idx - 1] = 1;
        queue.push(idx - 1);
      }
      if (gx + 1 < width && !visited[idx + 1] && src[idx + 1]) {
        visited[idx + 1] = 1;
        queue.push(idx + 1);
      }
      if (gy > 0 && !visited[idx - width] && src[idx - width]) {
        visited[idx - width] = 1;
        queue.push(idx - width);
      }
      if (gy + 1 < height && !visited[idx + width] && src[idx + width]) {
        visited[idx + width] = 1;
        queue.push(idx + width);
      }
    }

    if (queue.length >= 4) {
      clusters.push({
        count: queue.length,
        cx: sumX / queue.length,
        cy: sumY / queue.length,
        minX,
        maxX,
        minY,
        maxY,
      });
    }
  }

  clusters.sort((a, b) => b.count - a.count);
  return clusters.slice(0, maxClusters);
}

/**
 * Intersect the line `x*c + y*s = u` with `polygon` and return its `[vMin, vMax]` chord bounds.
 */
function polygonChordV(
  polygon: readonly Vec2[],
  c: number,
  s: number,
  u: number,
): [number, number] | null {
  let vMin = Infinity;
  let vMax = -Infinity;
  const n = polygon.length;
  for (let i = 0; i < n; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const ua = a.x * c + a.y * s;
    const ub = b.x * c + b.y * s;
    if ((ua <= u && ub >= u) || (ub <= u && ua >= u)) {
      const du = ub - ua;
      if (Math.abs(du) < 1e-9) {
        const va = a.y * c - a.x * s;
        const vb = b.y * c - b.x * s;
        if (va < vMin) vMin = va;
        if (va > vMax) vMax = va;
        if (vb < vMin) vMin = vb;
        if (vb > vMax) vMax = vb;
      } else {
        const t = (u - ua) / du;
        if (t >= -1e-6 && t <= 1 + 1e-6) {
          const px = a.x + (b.x - a.x) * t;
          const py = a.y + (b.y - a.y) * t;
          const v = py * c - px * s;
          if (v < vMin) vMin = v;
          if (v > vMax) vMax = v;
        }
      }
    }
  }
  return vMax > vMin + 1e-4 ? [vMin, vMax] : null;
}

/**
 * Find gap-cluster-targeted `(angle, rect)` pairs that aim directly from the largest
 * uncovered red lobes/corners into the adjacent safe white sink.
 */
export function findGapSinkTargets(
  grid: Grid,
  sink: Uint8Array,
  cells: Uint8Array | null,
  maxClusters = 4,
): Array<{ angle: number; rect: SinkRect }> {
  const clusters = extractGapClusters(grid, cells, maxClusters);
  if (!clusters.length) return [];

  const { width, height, x: gx0, y: gy0, step } = grid;
  const sinkPtsX: number[] = [];
  const sinkPtsY: number[] = [];
  for (let y = 0; y < height; y++) {
    const wy = gy0 + (y + 0.5) * step;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (sink[row + x]) {
        sinkPtsX.push(gx0 + (x + 0.5) * step);
        sinkPtsY.push(wy);
      }
    }
  }
  if (sinkPtsX.length < 3) return [];

  const out: Array<{ angle: number; rect: SinkRect }> = [];
  const stride = Math.max(1, Math.floor(sinkPtsX.length / 400));

  for (const cl of clusters) {
    let bestDist2 = Infinity;
    let nx = sinkPtsX[0];
    let ny = sinkPtsY[0];
    for (let i = 0; i < sinkPtsX.length; i += stride) {
      const dx = sinkPtsX[i] - cl.cx;
      const dy = sinkPtsY[i] - cl.cy;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist2) {
        bestDist2 = d2;
        nx = sinkPtsX[i];
        ny = sinkPtsY[i];
      }
    }
    const baseAng = Math.atan2(ny - cl.cy, nx - cl.cx);
    const tryAngles = [baseAng, baseAng + 0.24, baseAng - 0.24];

    for (const ang of tryAngles) {
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const corners = [
        [cl.minX, cl.minY],
        [cl.maxX, cl.minY],
        [cl.maxX, cl.maxY],
        [cl.minX, cl.maxY],
      ];
      let clVLo = Infinity;
      let clVHi = -Infinity;
      for (const [px, py] of corners) {
        const v = py * c - px * s;
        if (v < clVLo) clVLo = v;
        if (v > clVHi) clVHi = v;
      }

      const rects = findSinkRects(grid, sink, cells, ang);
      for (const r of rects) {
        const ovLo = Math.max(r.vLo, clVLo);
        const ovHi = Math.min(r.vHi, clVHi);
        if (ovHi - ovLo >= 0.8) {
          out.push({ angle: ang, rect: r });
          if (ovHi - ovLo < r.width * 0.82) {
            const margin = Math.min(1.0, (r.width - (ovHi - ovLo)) * 0.25);
            const tLo = Math.max(r.vLo, ovLo - margin);
            const tHi = Math.min(r.vHi, ovHi + margin);
            if (tHi - tLo >= 0.8) {
              out.push({
                angle: ang,
                rect: {
                  ...r,
                  vLo: tLo,
                  vHi: tHi,
                  width: tHi - tLo,
                  area: (tHi - tLo) * r.depth,
                },
              });
            }
          }
          break;
        }
      }
    }
  }

  return out;
}

/**
 * Build a straight, zero-tilt backward-grown block whose trailing non-white body terminates
 * strictly inside `rect`. Dynamic lateral steering lets ribbons track tapered triangular lobes
 * while keeping trailing non-white bodies strictly inside `[rect.vLo, rect.vHi]`.
 * Returned base-first so it can be prepended underneath the existing stack (`blk.concat(cur)`).
 */
export function buildSinkBlock(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  rect: SinkRect,
  gap: number,
  lim: number,
  flip: 1 | -1,
  pad: number,
  steer = false,
): Pose[] {
  if (lim < 1) return [];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const vCenterInit = (rect.vLo + rect.vHi) * 0.5;
  const usableW = rect.vHi - rect.vLo - pad * 2;
  if (usableW < 0.3) return [];
  const syMax = Math.min(4.95, usableW / spec.effectiveLen);
  const uNear = rect.uNear;
  const uFar = rect.uFar - pad;
  if (uFar - uNear < 0.6) return [];

  const st: Pose[] = [];
  const rim = spec.contour;
  let u = uNear + (rim ? 0 : Math.min(0.6, (uFar - uNear) * 0.14));
  let curSy = syMax;
  let curV = vCenterInit;
  let lastV = vCenterInit;
  // For third_deco_45, exact one-sided edge-sealing taper keeps the pure-white edge fixed while
  // pulling the cyan-prone row-01 edge inward by 2*halfW*taper per step -> zero cyan side lines!
  const thirdTaper = spec.taper ?? 0.014;
  // Monotonic Shadow Subset Invariant: every subsequent stamp `i` (drawn UNDER stamp `i-1`)
  // keeps its full lateral interval `[v - halfW, v + halfW]` strictly inside `[shadowLo, shadowHi]`
  // of stamp `i-1`, guaranteeing zero sideways cyan/orange bleed!
  let shadowLo = rect.vLo + pad;
  let shadowHi = rect.vHi - pad;

  for (let i = 0; i < lim; i++) {
    let vUse = curV;
    if (steer) {
      const chord = polygonChordV(shape.polygon, c, s, u);
      if (chord) {
        const chordW = chord[1] - chord[0];
        const maxSyChord = (chordW * 0.96) / spec.effectiveLen;
        if (maxSyChord < curSy && maxSyChord >= 0.015) {
          curSy = Math.max(0.015, maxSyChord);
        }
        const halfW = curSy * spec.effectiveLen * 0.5;
        const minV = shadowLo + halfW;
        const maxV = shadowHi - halfW;
        if (maxV >= minV) {
          const targetV = (chord[0] + chord[1]) * 0.5;
          vUse = Math.max(minV, Math.min(maxV, targetV));
          curV = vUse;
        }
      }
    }

    const sx = Math.min(4.95, (uFar - u) / spec.bodyDepth, curSy * 4.92);
    if (sx < 0.015 || sx < curSy * 0.201) break;
    const makePose = (vv: number, dScale: number, wScale: number) => {
      const at = { x: u * c - vv * s, y: u * s + vv * c };
      if (rim && st.length) {
        const previous = st[st.length - 1];
        const priorAngle = Math.atan2(previous.sin, previous.cos);
        const slope = Math.atan(rim.slope * dScale / (wScale * flip));
        const oldSlope = Math.atan(rim.slope * previous.sx / previous.sy);
        const theta = priorAngle + (slope - oldSlope) * 0.15;
        const edge = toWorld(previous, rim.center);
        const step = gap * rim.width * previous.sx;
        const shift = vv - lastV;
        return place(m, {x:edge.x-step*c-shift*s, y:edge.y-step*s+shift*c},
          dScale, wScale * flip, theta, rim.center);
      }
      return spec.third
        ? place(m, at, dScale, wScale * flip, angle, spec.pivot)
        : place(m, at, wScale * flip, dScale, angle + Math.PI / 2, spec.pivot);
    };

    let p = makePose(vUse, sx, curSy);
    if (!contained(p, shape)) {
      let ok: Pose | null = null;
      const chord = steer ? polygonChordV(shape.polygon, c, s, u) : null;
      const targetV = chord ? (chord[0] + chord[1]) * 0.5 : vUse;
      for (const f of [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.14]) {
        const nextSy = curSy * f;
        if (nextSy < 0.012) break;
        const d2 = Math.min(sx, nextSy * 4.92);
        if (d2 < 0.015 || d2 < nextSy * 0.201) continue;
        const halfW = nextSy * spec.effectiveLen * 0.5;
        const minV = shadowLo + halfW;
        const maxV = shadowHi - halfW;
        const tryVs =
          steer && maxV >= minV
            ? [
                Math.max(minV, Math.min(maxV, targetV)),
                Math.max(minV, Math.min(maxV, (vUse + targetV) * 0.5)),
                Math.max(minV, Math.min(maxV, vUse)),
              ]
            : [vUse];
        for (const tv of tryVs) {
          const q = makePose(tv, d2, nextSy);
          if (contained(q, shape)) {
            ok = q;
            curSy = nextSy;
            curV = tv;
            vUse = tv;
            break;
          }
        }
        if (ok) break;
      }
      if (!ok) break;
      p = ok;
    }
    lastV = vUse;
    st.push(p);
    if (steer) {
      // Tighten shadow bounds to the placed stamp's solid white span so deeper stamps never peek out sideways.
      const solidHalfW = curSy * spec.effectiveLen * 0.46;
      shadowLo = Math.max(shadowLo, vUse - solidHalfW);
      shadowHi = Math.min(shadowHi, vUse + solidHalfW);
      if (shadowHi - shadowLo < 0.3) break;
    }
    if (spec.third) {
      // Exact one-sided edge seal: shift center by +halfW*taper*flip and shrink sy by (1-taper).
      // Pure-white edge stays fixed; cyan-prone row-01 edge pulls inward by 2*halfW*taper under previous stamp.
      const deltaHalfW = curSy * (spec.effectiveLen * 0.5) * thirdTaper;
      curV += deltaHalfW * flip;
      curSy *= 1 - thirdTaper;
      if (curSy < 0.015) break;
    } else {
      curSy *= 0.999;
    }
    const actualD = spec.third ? Math.abs(p.sx) : Math.abs(p.sy);
    u -= gap * actualD;
  }

  return st.reverse();
}

// Plan in paint order. The first white rim faces the boundary, and the last
// coloured tip must fit under the pocket or an already verified white patch.
export function outsideInBlock(
  shape: Shape, m: Material, spec: WhiteMaterialSpec, angle: number, rect: SinkRect,
  gap: number, limit: number, flip: 1 | -1, pad: number,
): Pose[] {
  const c = Math.cos(angle), s = Math.sin(angle);
  const mid = (rect.vHi + rect.vLo) / 2;
  const chord = polygonChordV(shape.polygon, -s, c, mid);
  if (!chord) return [];
  const boundary = -chord[1];
  const tip = rect.uFar - pad;
  const depth = spec.bodyDepth;
  const width = Math.min(4.95, (rect.width - 2 * pad) / spec.effectiveLen);
  if (width <= 0 || tip <= rect.uNear) return [];
  const inner = Math.min(4.95, width * 4.9, (tip - rect.uNear) / depth);
  if (inner < width / 5) return [];
  const ratio = 1 + gap / depth;
  const taper = spec.third ? 1 - (spec.taper ?? 0.014) : 1;
  // The maximum reach follows from the number of overlapping white rims
  // available. Try the boundary first, then pull back until the hull fits.
  const reach = Math.min(4.95, (tip - boundary) / depth, inner * ratio ** (limit - 1));
  if (reach < inner) return [];
  const pose = (size: number, span: number) => {
    const u = tip - size * depth;
    const v = mid + flip * (width - span) * spec.effectiveLen / 2;
    const at = {x:u*c-v*s, y:u*s+v*c};
    return spec.third ? place(m, at, size, span * flip, angle, spec.pivot)
      : place(m, at, span * flip, size, angle + Math.PI/2, spec.pivot);
  };
  for (let outer = reach; outer >= inner * 0.999; outer /= ratio) {
    const steps = Math.min(limit - 1, Math.ceil(Math.log(outer / inner) / Math.log(ratio) - 1e-8));
    const span = width * taper ** steps;
    if (outer > 5 * span || !contained(pose(outer, span), shape)) continue;
    const stack: Pose[] = [];
    for (let j = steps; j >= 0; j--) {
      const size = inner * (outer / inner) ** (j / Math.max(1, steps));
      const p = pose(size, width * taper ** j);
      if (!contained(p, shape)) return [];
      stack.push(p);
    }
    return stack;
  }
  return [];
}

export interface PinwheelOptions {
  seedPerPocket?: boolean;
  /** Restrict growth to one pocket, without changing the verification grid. */
  pocketMask?: Uint8Array;
  outsideIn?: boolean;
  angles: number[];
  gap: number;
  blockLims: number[];
  maxRounds: number;
  leakWeight: number;
  lookaheadRounds?: number;
  /** Soft wall-clock deadline (performance.now() ms) to keep passes responsive. */
  deadlineMs?: number;
  /** Optional fine-grid check called only when a candidate beats the current round best. */
  gpuFine?: {grid:Grid;minScale:number;leakCap:number};
  verifyFine?: (stack: readonly Pose[]) => boolean;
  /** Enable gap-cluster targeting and dynamic lateral steering for pointed corners. */
  targetGaps?: boolean;
  /** Override the marginal coverage ranking exponent for established sinks. */
  layerExponent?: number;
  /** Threshold & cyan mode for ultra-fast associative `cur OVER blk` coarse pre-screening. */
  threshold?: number;
  concentrateCyan?: boolean | number;
  onEval?: () => void;
  maxCandidateLeakRatio?: number;
  /** Retain ranked alternatives for a single independent exact retry. */
  onRankedCandidates?: (candidates: readonly {st: Pose[]; score: number}[]) => void;
  /** Optional round callback for live incremental progress publishing. */
  onRound?: (stack: Pose[], evalResult: PinwheelVerifyResult, round: number) => void;
  abortCheck?: () => boolean;
}

/**
 * Ultra-fast associative coarse evaluator for `blk.concat(cur)` = `cur OVER blk`.
 * Skips every pixel where `cur` is already opaque (`opaqueAbove === 1`) and composites ONLY
 * the ~15–40 new layers in `blk` instead of re-compositing all 200+ layers of `cur`.
 */
function evalBlockUnderCur(
  blk: readonly Pose[],
  grid: Grid,
  curRgba: Uint8Array,
  opaqueAbove: Float32Array,
  blkRgba: Uint8Array,
  outMask: Uint8Array | null,
  threshold: number,
  concentrateCyan: boolean | number,
): { coveredRatio: number; leakRatio: number } | null {
  const maxOutsideCyan = resolveMaxOutsideCyan(threshold, concentrateCyan);
  const wasmRes = evalBlockUnderCurWasm(blk, grid, curRgba, opaqueAbove, outMask, threshold, maxOutsideCyan);
  if (wasmRes !== undefined) return wasmRes;
  const n = grid.zone.length;
  blkRgba.fill(0);
  for (let p = 0; p < blk.length; p++) {
    footprint(
      blk[p],
      grid,
      (i, src) => {
        const off = i * 4;
        const a = src[3] / 255;
        const behind = (blkRgba[off + 3] / 255) * (1 - a);
        const alpha = a + behind;
        if (alpha > 0) {
          blkRgba[off] = Math.round((src[0] * a + blkRgba[off] * behind) / alpha);
          blkRgba[off + 1] = Math.round((src[1] * a + blkRgba[off + 1] * behind) / alpha);
          blkRgba[off + 2] = Math.round((src[2] * a + blkRgba[off + 2] * behind) / alpha);
          blkRgba[off + 3] = Math.round(255 * alpha);
        }
      },
      undefined, opaqueAbove,
    );
  }

  const whiteChroma = Math.max(8, threshold);
  const leakChroma = whiteChroma + 4;
  const zone = grid.zone;
  let covered = 0;
  let leakSamples = 0;

  for (let i = 0; i < n; i++) {
    const z = zone[i];
    const j = i * 4;
    const caByte = curRgba[j + 3];
    let r: number;
    let g: number;
    let b: number;
    let a: number;

    if (caByte === 255) {
      r = curRgba[j];
      g = curRgba[j + 1];
      b = curRgba[j + 2];
      a = 255;
    } else {
      const baByte = blkRgba[j + 3];
      if (baByte === 0) {
        r = curRgba[j];
        g = curRgba[j + 1];
        b = curRgba[j + 2];
        a = caByte;
      } else if (caByte === 0) {
        r = blkRgba[j];
        g = blkRgba[j + 1];
        b = blkRgba[j + 2];
        a = baByte;
      } else {
        const ca = caByte / 255;
        const behind = (baByte / 255) * (1 - ca);
        const alpha = ca + behind;
        r = Math.round((curRgba[j] * ca + blkRgba[j] * behind) / alpha);
        g = Math.round((curRgba[j + 1] * ca + blkRgba[j + 1] * behind) / alpha);
        b = Math.round((curRgba[j + 2] * ca + blkRgba[j + 2] * behind) / alpha);
        a = Math.round(255 * alpha);
      }
    }

    if (z === 0) {
      if (a >= 8) return null;
      if (outMask) outMask[i] = 0;
      continue;
    }
    if (z === 2) {
      if (outMask) outMask[i] = 0;
      continue;
    }

    if (maxOutsideCyan > 0) {
      const cyan = Math.min(g, b) - r;
      if (cyan * a > maxOutsideCyan * 255) return null;
    }

    const hi = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
    const lo = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
    const invHi = 255 - lo;
    const chroma = hi - lo;

    const isWhite = a >= 245 && invHi <= threshold && chroma <= whiteChroma;
    if (isWhite) covered += 1;
    if (a >= LEAK_MIN_ALPHA && (invHi > threshold + LEAK_BRIGHTNESS_PAD || chroma > leakChroma)) {
      leakSamples += 1;
    }
    if (outMask) {
      outMask[i] = (isWhite ? 1 : 0) | (a < 245 ? 2 : 0);
    }
  }

  if (covered === 0) return null;
  return { coveredRatio: covered / grid.total, leakRatio: leakSamples / grid.total };
}

export interface PinwheelVerifyResult {
  coveredRatio: number;
  leakRatio: number;
  mask: Uint8Array;
  cells: Uint8Array;
}

/**
 * Multi-round Pinwheel Safe-Sink Cascade:
 * Prepends straight zero-tilt blocks underneath `initialStack` so every block's trailing
 * non-white body lands cleanly inside the existing solid white area or the orange dump zone.
 */
type CascadeResult = { stack: Pose[]; eval: PinwheelVerifyResult; history: Pose[][] } | null;
type SeedBatch = {grid:Grid; material:Material; cyan:number; threshold:number} &
  ({current:Uint8Array;blocks:Pose[][]}|{stack:Pose[]});

type CascadeArgs = [Pose[],PinwheelVerifyResult|null,Shape,Material,WhiteMaterialSpec,number,
  (stack:readonly Pose[])=>PinwheelVerifyResult|null,PinwheelOptions];
export function runPinwheelCascade(...args: CascadeArgs): CascadeResult {
  const result=pinwheelRounds(...args).next();
  if(!result.done)throw Error('Unexpected asynchronous seed');
  return result.value;
}

export async function runThirdSeed(backend:import('./thirdGpu').ThirdBackend | undefined,
  ...args:CascadeArgs):Promise<CascadeResult>{
  if(!backend?.available)return runPinwheelCascade(...args);
  const rounds=pinwheelRounds(...args,true);
  let next=rounds.next();
  while(!next.done){
    const batch=next.value;
    const {grid,material,cyan,threshold}=batch;
    const scores=await backend.dispatch(d=>'stack' in batch
      ? d.fine(grid,material,batch.stack,cyan,threshold)
      : d.seed(grid,material,batch.current,batch.blocks,cyan,threshold));
    next=rounds.next(scores);
  }
  return next.value;
}

function* pinwheelRounds(
  initialStack: Pose[],
  initialEval: PinwheelVerifyResult | null,
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  opts: PinwheelOptions,
  parallel=false,
): Generator<SeedBatch,CascadeResult,Uint32Array|null> {
  let cur = initialStack;
  let curV = initialEval;
  const history: Pose[][] = [];
  const g = shape.grid;
  const lookahead = opts.lookaheadRounds ?? 4;

  const flips: ReadonlyArray<1 | -1> = spec.third ? [1, -1] : [1];
  const useFastAssoc = opts.threshold !== undefined;
  const nGrid = g.zone.length;
  const curRgba = useFastAssoc ? new Uint8Array(nGrid * 4) : null;
  const blkRgba = useFastAssoc ? new Uint8Array(nGrid * 4) : null;
  const opaqueAbove = useFastAssoc ? new Float32Array(nGrid) : null;
  const fastMask = useFastAssoc ? new Uint8Array(nGrid) : null;

  const shouldStop = () => Boolean(opts.abortCheck?.() || (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs));
  for (let round = 0; round < opts.maxRounds && cur.length < cap - 2; round++) {
    if (shouldStop()) break;
    const sink = buildSinkMask(g, curV?.mask ?? null);
    if (opts.pocketMask) {
      for (let i = 0; i < sink.length; i++) {
        if (g.zone[i] === 2 && !opts.pocketMask[i]) sink[i] = 0;
      }
    }
    const components = !curV && round === 0 && opts.seedPerPocket !== false
      ? splitConnectedMask(g, sink) : [];
    const remB = cap - cur.length;
    const pad = round === 0 && !curV ? (spec.contour ? 0.18 : 0.35) : g.step * 0.7;
    const layerExp = opts.layerExponent ?? (remB <= 45 ? 0.38 : 0.72);

    if (useFastAssoc && curRgba && opaqueAbove) {
      curRgba.fill(0);
      if (cur.length) composite(cur, g, curRgba);
      for (let i = 0; i < nGrid; i++) {
        opaqueAbove[i] = curRgba[i * 4 + 3] === 255 ? 1 : 0;
      }
    }

    const lims = opts.blockLims
      .map((l) => Math.min(remB, l))
      .filter((l, idx, arr) => l >= 1 && arr.indexOf(l) === idx);

    // Pre-screen all candidates with fast associative `cur OVER blk`, then exact-verify only top candidates.
    const topCands: Array<{ st: Pose[]; v: PinwheelVerifyResult | null; score: number }> = [];
    const maxTop = opts.verifyFine ? 8 : useFastAssoc ? 5 : 1;

    const blocks:Pose[][]=[];
    const angles:number[]=[];
    const tryCandidate = (ang: number, rect: SinkRect, lim: number, flip: 1 | -1, steer: boolean, cached?: Pose[]) => {
      const blk = cached ?? (opts.outsideIn
        ? outsideInBlock(shape, m, spec, ang, rect, opts.gap, lim, flip, pad)
        : buildSinkBlock(shape, m, spec, ang, rect, opts.gap, lim, flip, pad, steer));
      if (!blk.length) return;
      if (blk.length + cur.length > cap) return;
      if(parallel && curRgba){
        blocks.push(blk);angles.push(ang);
      }else evaluate(ang,blk);
    };

    const evaluate = (ang:number,blk:Pose[],gpu?:{coveredRatio:number;leakRatio:number})=>{
      let mv: PinwheelVerifyResult | null = null;
      let cov: number;
      let leak: number;
      let evalMask: Uint8Array | null = null;

      if (useFastAssoc && curRgba && opaqueAbove && blkRgba) {
        opts.onEval?.();
        const wantMask = round < lookahead ? fastMask : null;
        const fast = gpu ?? evalBlockUnderCur(
          blk,
          g,
          curRgba,
          opaqueAbove,
          blkRgba,
          wantMask,
          opts.threshold!,
          opts.concentrateCyan ?? false,
        );
        if (!fast) return;
        cov = fast.coveredRatio;
        leak = fast.leakRatio;
        evalMask = wantMask;
      } else {
        mv = verifyCoarse(blk.concat(cur));
        if (!mv) return;
        cov = mv.coveredRatio;
        leak = mv.leakRatio;
        evalMask = mv.mask;
      }

      if (opts.maxCandidateLeakRatio !== undefined && leak > opts.maxCandidateLeakRatio) return;
      const gain = cov - (curV?.coveredRatio ?? 0);
      if (gain <= 0.0015) return;
      const leakInc = Math.max(0, leak - (curV?.leakRatio ?? 0));
      let score = gain / Math.pow(Math.max(4, blk.length), layerExp) - opts.leakWeight * leakInc;
      const bestSoFar = topCands.length ? topCands[0].score : -Infinity;
      if (evalMask && round < lookahead && gain > 0.008 && score > bestSoFar * 0.7) {
        const nextSink = buildSinkMask(g, evalMask);
        const nextRect = findSinkRects(g, nextSink, null, ang + Math.PI / 2)[0];
        if (nextRect) {
          score += 0.25 * (nextRect.area / Math.max(1, shape.extent * shape.extent));
        }
      }
      if (topCands.length < maxTop || score > topCands[topCands.length - 1].score) {
        const merged = blk.concat(cur);
        let pos = topCands.length;
        while (pos > 0 && score > topCands[pos - 1].score) pos--;
        topCands.splice(pos, 0, { st: merged, v: mv, score });
        if (topCands.length > maxTop) topCands.length = maxTop;
      }
    };

    for (let ai = 0; ai < opts.angles.length; ai++) {
      if (shouldStop()) break;
      const ang = opts.angles[ai];
      const rects = findPerPocketSinkRects(g, sink, curV?.cells ?? null, ang, components);
      for (let ri = 0; ri < rects.length; ri++) {
        if (shouldStop()) break;
        const rect = rects[ri];
        // A sink-first run is independent of the budget until truncated.
        // It is stored in paint order, so shorter runs are suffixes.
        const longest = !opts.outsideIn && lims.length > 1
          ? flips.map(f => buildSinkBlock(shape, m, spec, ang, rect, opts.gap, Math.max(...lims), f, pad))
          : undefined;
        for (let li = 0; li < lims.length; li++) {
          const lim = lims[li];
          for (let fi = 0; fi < flips.length; fi++) {
            const full = longest?.[fi];
            if (full && li && full.length <= lims[li-1] && lim >= full.length) continue;
            tryCandidate(ang, rect, lim, flips[fi], false, full?.slice(-lim));
          }
        }
      }
    }

    // Gap-cluster-targeted steered shingles directly aim into uncovered lobes & sharp corners
    // once a base white sink exists (or during dedicated patch rounds).
    if ((opts.targetGaps || round >= 3) && curV && !shouldStop()) {
      const gapTargets = findGapSinkTargets(g, sink, curV.cells, 4);
      const gapLim = lims[lims.length - 1];
      for (let gi = 0; gi < Math.min(10, gapTargets.length); gi++) {
        if (shouldStop()) break;
        const gt = gapTargets[gi];
        for (const flip of flips) {
          if (!opts.outsideIn) tryCandidate(gt.angle, gt.rect, gapLim, flip, true);
          tryCandidate(gt.angle, gt.rect, gapLim, flip, false);
        }
      }
    }

    if(blocks.length && curRgba){
      const scores=yield {grid:g,material:m,current:curRgba,blocks,threshold:opts.threshold!,
        cyan:resolveMaxOutsideCyan(opts.threshold!,opts.concentrateCyan??false)};
      blocks.forEach((block,i)=>{
        if(!scores)evaluate(angles[i],block);
        else if(!scores[3*i]&&scores[3*i+1])evaluate(angles[i],block,{
          coveredRatio:scores[3*i+1]/g.total,leakRatio:scores[3*i+2]/g.total
        });
      });
    }
    opts.onRankedCandidates?.(topCands);
    let bestAdd: { st: Pose[]; v: PinwheelVerifyResult; score: number } | null = null;
    for (let ci = 0; ci < topCands.length; ci++) {
      if (shouldStop()) break;
      const cand = topCands[ci];
      const exactCoarse = cand.v ?? verifyCoarse(cand.st);
      if (!exactCoarse) continue;
      if (exactCoarse.coveredRatio - (curV?.coveredRatio ?? 0) <= 0.001) continue;
      const screen=opts.gpuFine;
      let valid:boolean|undefined;
      if(parallel&&screen&&cand.st.length<=2048){
        if(cand.st.some(p=>Math.min(Math.abs(p.sx),Math.abs(p.sy))<screen.minScale))continue;
        const scores=yield {grid:screen.grid,material:m,stack:cand.st,threshold:opts.threshold!,
          cyan:resolveMaxOutsideCyan(opts.threshold!,opts.concentrateCyan??false)};
        if(scores)valid=!scores[0]&&scores[1]>0&&scores[2]<=screen.grid.total*screen.leakCap;
      }
      if (valid ?? (!opts.verifyFine || opts.verifyFine(cand.st))) {
        bestAdd = { st: cand.st, v: exactCoarse, score: cand.score };
        break;
      }
    }

    if (!bestAdd) break;
    cur = bestAdd.st;
    curV = bestAdd.v;
    history.push(cur);
    opts.onRound?.(cur, curV, round);
  }

  return curV ? { stack: cur, eval: curV, history } : null;
}

/**
 * Full-polygon straight zero-tilt base sweep (for `!concentrateCyan` coverage mode and `royal`).
 * Covers the long axis quickly with clean spacing and shrinks uniformly if curved outlines reject corners.
 */
export function buildBaseSweep(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  gap: number,
  budget: number,
  flip: 1 | -1,
  sideOffsetRatio = 0,
): Pose[] {
  if (budget < 1) return [];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const along = shape.polygon.map((p) => p.x * c + p.y * s);
  const across = shape.polygon.map((p) => p.y * c - p.x * s);
  const lo = Math.min(...along);
  const hi = Math.max(...along);
  const left = Math.min(...across);
  const right = Math.max(...across);
  const breadth = right - left;
  const span = Math.min(4.95, Math.max(0.05, (breadth / spec.effectiveLen) * 0.92));
  const side = (left + right) * 0.5 + breadth * sideOffsetRatio;
  const depth = spec.bodyDepth + 1.2;
  const start = lo + (hi - lo) * 0.08;
  const end = Math.max(start, hi - Math.max(span * 0.205 * depth, (hi - start) * Math.pow(Math.max(0.01, 1 - gap / depth), Math.max(1, budget - 1))));
  if (end === start && budget > 1) return [];
  const ratio = Math.pow(Math.max(0.01, (hi - end) / (hi - start)), 1 / Math.max(1, budget - 1));

  const plan: Pose[] = [];
  const stack: Pose[] = [];
  for (let i = 0; i < budget; i++) {
    const x = hi - (hi - start) * Math.pow(ratio, i);
    const size = Math.min(4.95, span * 4.92, (hi - x) / depth, (x - lo) / (spec.third ? 2.4 : 1.1));
    if (size < 0.005) continue;
    const at = { x: x * c - side * s, y: x * s + side * c };
    const pose = spec.third
      ? place(m, at, size, span * flip, angle, spec.pivot)
      : place(m, at, span * flip, size, angle + Math.PI / 2, spec.pivot);
    plan.push(pose);
    if (contained(pose, shape)) stack.push(pose);
  }
  if (stack.length >= budget * 0.85) return stack;
  for (const factor of [0.88, 0.76, 0.64, 0.52, 0.4]) {
    const smaller: Pose[] = [];
    for (const p of plan) {
      const x = shape.focus.x + (p.x - shape.focus.x) * factor;
      const y = shape.focus.y + (p.y - shape.focus.y) * factor;
      const q = place(m, { x, y }, p.sx * factor, p.sy * factor, (p.deg * Math.PI) / 180, { x: 0, y: 0 });
      if (contained(q, shape)) smaller.push(q);
    }
    if (smaller.length >= budget * 0.9 || smaller.length > stack.length * 1.5) return smaller;
  }
  return stack;
}

/**
 * Multi-band parallel sweep (for `!concentrateCyan` coverage mode and `royal`).
 * Covers wide rectangles/circles efficiently with alternating mirror flips.
 */
export function buildMultiBandSweep(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  rows: number,
  gap: number,
  budget: number,
): Pose[] {
  const r = Math.max(2, Math.min(4, rows));
  const perRow = Math.max(2, Math.floor(budget / r));
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const along = shape.polygon.map((p) => p.x * c + p.y * s);
  const across = shape.polygon.map((p) => p.y * c - p.x * s);
  const lo = Math.min(...along);
  const hi = Math.max(...along);
  const left = Math.min(...across);
  const right = Math.max(...across);
  const bandH = (right - left) / r;
  // Generous lateral overlap eliminates curved-rim seams (especially royal_deco_47).
  const overlapMult = spec.third ? 1.08 : 1.32;
  const span = Math.min(4.95, Math.max(0.05, (bandH * overlapMult) / spec.effectiveLen));
  const depth = spec.bodyDepth + 1.0;
  const stack: Pose[] = [];

  const stepBias = Math.max(0.85, Math.min(1.15, gap / Math.max(0.01, spec.baseGap)));
  // Order outer bands first so the band nearest `shape.focus` lands on top.
  const focusV = shape.focus.y * c - shape.focus.x * s;
  const rowOrder = Array.from({ length: r }, (_, idx) => idx).sort((a, b) => {
    const va = left + (a + 0.5) * bandH;
    const vb = left + (b + 0.5) * bandH;
    return Math.abs(vb - focusV) - Math.abs(va - focusV);
  });
  for (const row of rowOrder) {
    const flip: 1 | -1 = row % 2 === 0 ? 1 : -1;
    const vMid = left + (row + 0.5) * bandH;
    const start = lo + (hi - lo) * 0.08;
    const end = Math.max(start, hi - Math.max(span * 0.22 * depth, (hi - start) * 0.14 * stepBias));
    const ratio = Math.pow(Math.max(0.02, (hi - end) / Math.max(0.1, hi - start)), 1 / Math.max(1, perRow - 1));
    for (let i = 0; i < perRow && stack.length < budget; i++) {
      const u = hi - (hi - start) * Math.pow(ratio, i);
      const size = Math.min(4.95, span * 4.92, (hi - u) / depth, (u - lo) / (spec.third ? 2.2 : 1.0));
      if (size < 0.005) continue;
      const at = { x: u * c - vMid * s, y: u * s + vMid * c };
      const pose = spec.third
        ? place(m, at, size, span * flip, angle, spec.pivot)
        : place(m, at, span * flip, size, angle + Math.PI / 2, spec.pivot);
      if (contained(pose, shape)) stack.push(pose);
    }
  }
  return stack;
}

/**
 * Polygon-contour inward-collapsing vortex shell (learned from human `role-2025-06-02T234950.915.twrole`).
 * Samples evenly along the actual target polygon boundary and shrinks concentric rings
 * smoothly toward `center` (typically `shape.focus`, the orange dump centroid), placing outer
 * rings underneath inner rings so every inner ring covers the outer ring's non-white belly.
 */
export function buildContourVortex(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  gap: number,
  budget: number,
  seed: number,
  useFocus = true,
): Pose[] {
  const poly = shape.polygon;
  if (budget < 6 || poly.length < 3) return [];

  // Compute signed area so outward edge normals are always oriented outward.
  let area2 = 0;
  let polyCx = 0;
  let polyCy = 0;
  const segLen: number[] = [];
  let perim = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area2 += a.x * b.y - b.x * a.y;
    polyCx += a.x;
    polyCy += a.y;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    segLen.push(l);
    perim += l;
  }
  if (perim < 1e-4) return [];
  polyCx /= poly.length;
  polyCy /= poly.length;
  const ccw = area2 >= 0 ? 1 : -1;
  const center = useFocus ? shape.focus : { x: polyCx, y: polyCy };

  // Average radial distance from boundary to sink center.
  let avgDist = 0;
  for (let i = 0; i < poly.length; i++) {
    avgDist += Math.hypot(poly[i].x - center.x, poly[i].y - center.y);
  }
  avgDist = Math.max(2, avgDist / poly.length);

  const ringCountChoices = [
    Math.max(4, Math.min(26, Math.round(Math.sqrt(budget) * 0.9))),
    Math.max(4, Math.min(30, Math.round(Math.sqrt(budget) * 1.15))),
    Math.max(4, Math.min(22, Math.round(Math.sqrt(budget) * 0.72))),
  ];
  const basePerRing = Math.max(6, Math.min(32, Math.round(budget / ringCountChoices[seed % ringCountChoices.length])));
  const rings = Math.max(3, Math.floor(budget / Math.max(4, basePerRing * 0.65)));
  const flipBase: 1 | -1 = seed % 2 === 0 ? 1 : -1;
  const overlapMult = spec.third ? 1.25 : 1.45;

  const sampleBoundary = (sDist: number) => {
    let rem = ((sDist % perim) + perim) % perim;
    for (let i = 0; i < poly.length; i++) {
      const l = segLen[i];
      if (rem <= l || i === poly.length - 1) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const t = l > 1e-6 ? rem / l : 0;
        const dx = (b.x - a.x) / Math.max(1e-6, l);
        const dy = (b.y - a.y) / Math.max(1e-6, l);
        // Inward normal for CCW polygon is (-dy, dx); for CW is (dy, -dx).
        return {
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          inx: -dy * ccw,
          iny: dx * ccw,
        };
      }
      rem -= l;
    }
    return { x: poly[0].x, y: poly[0].y, inx: 0, iny: 1 };
  };

  const stack: Pose[] = [];
  let t = 0.03;
  const phase = (seed * 0.6180339887) % 1;

  for (let ri = 0; ri < rings && stack.length < budget && t < 0.96; ri++) {
    const scaleRing = Math.max(0.12, 1 - t);
    const nPts = Math.max(
      4,
      Math.min(budget - stack.length, Math.round(basePerRing * Math.pow(scaleRing, 0.55))),
    );
    const ringChord = (perim * scaleRing) / Math.max(1, nPts);
    const ringFlip: 1 | -1 = ri % 2 === 0 ? flipBase : flipBase === 1 ? -1 : 1;
    let avgDepthScale = 0;
    let placedInRing = 0;

    for (let j = 0; j < nPts && stack.length < budget; j++) {
      const sDist = ((j + ((ri * 0.37 + phase) % 1)) / nPts) * perim;
      const bp = sampleBoundary(sDist);
      const qx = bp.x + (center.x - bp.x) * t;
      const qy = bp.y + (center.y - bp.y) * t;
      const toCx = center.x - qx;
      const toCy = center.y - qy;
      const dist = Math.hypot(toCx, toCy);
      if (dist < 0.35) continue;

      const radX = toCx / dist;
      const radY = toCy / dist;
      // Blend inward edge normal (near boundary) with radial vector to dump center (inner rings).
      const blend = Math.min(1, t * 1.4);
      const dirX = bp.inx * (1 - blend) + radX * blend;
      const dirY = bp.iny * (1 - blend) + radY * blend;
      const ang = Math.atan2(dirY, dirX);

      const wScale = Math.min(4.95, Math.max(0.05, (ringChord * overlapMult) / spec.effectiveLen));
      const dScale = Math.min(4.95, wScale * 4.6, (dist * 0.92) / spec.bodyDepth);
      if (dScale < 0.015 || dScale < wScale * 0.205) continue;

      const makeAt = (tAdj: number, fScale: number) => {
        const px = bp.x + (center.x - bp.x) * tAdj;
        const py = bp.y + (center.y - bp.y) * tAdj;
        const ws = Math.max(0.012, wScale * fScale);
        const ds = Math.min(4.95, Math.max(0.015, dScale * fScale), ws * 4.85);
        return spec.third
          ? place(m, { x: px, y: py }, ds, ws * ringFlip, ang, spec.pivot)
          : place(m, { x: px, y: py }, ws * ringFlip, ds, ang + Math.PI / 2, spec.pivot);
      };

      let pose = makeAt(t, 1);
      if (!contained(pose, shape)) {
        let ok: Pose | null = null;
        for (const [dtTry, fTry] of [
          [0.03, 0.92],
          [0.06, 0.85],
          [0.04, 0.72],
          [0.08, 0.6],
          [0.12, 0.45],
        ] as const) {
          if (t + dtTry >= 0.97) continue;
          const q = makeAt(t + dtTry, fTry);
          if (contained(q, shape)) {
            ok = q;
            break;
          }
        }
        if (!ok) continue;
        pose = ok;
      }
      stack.push(pose);
      avgDepthScale += spec.third ? Math.abs(pose.sx) : Math.abs(pose.sy);
      placedInRing += 1;
    }

    const effDepth = placedInRing > 0 ? avgDepthScale / placedInRing : 0.35;
    // Advance inward strictly by `gap * effDepth` world units so inner ring cleanly hides outer belly.
    const stepT = Math.max(0.006, Math.min(0.1, (gap * effDepth * 0.95) / avgDist));
    t += stepT;
  }

  return stack;
}

/**
 * Concentric rings base layout converging onto `shape.focus` (effective for circles & large squares
 * when `concentrateCyan` is disabled).
 */
export function buildRingsBase(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  pass: number,
  budget: number,
): Pose[] {
  const { focus, radius } = shape;
  const stack: Pose[] = [];
  const phase = (pass * 0.6180339887) % 1;
  const count = Math.min(budget, Math.max(3, Math.round(Math.sqrt(budget) * [0.65, 0.9, 1.15, 0.5][pass % 4])));
  const rows = Math.max(1, Math.floor(budget / count));
  const width = (spec.third ? 0.118 : 0.081) * Math.min(1, Math.sqrt(500 / budget)) * [1, 0.85, 1.12, 0.95][Math.floor(pass / 4) % 4];
  const stretch = Math.max(0.21, Math.min(4, (2 * Math.PI) / (count * width * (8 + phase * 7))));
  const tilt = spec.third ? 0 : Math.PI / 2;
  const outer = Math.sqrt(shape.grid.total / Math.PI) * shape.grid.step;
  const end = Math.min(outer * 0.8, radius * 0.94);

  for (let i = 0; i < rows; i++) {
    const r = outer * Math.pow(Math.max(0.05, end / Math.max(0.1, outer)), (i + 0.5) / rows);
    const size = Math.min(4.95 / Math.max(1, stretch), r * width);
    for (let j = 0; j < count; j++) {
      const a = ((j + ((i * 0.381966 + phase) % 1)) * 2 * Math.PI) / count;
      const at = { x: focus.x + r * Math.cos(a), y: focus.y + r * Math.sin(a) };
      const pose = spec.third
        ? place(m, at, size, size * stretch, a + Math.PI + tilt, spec.pivot)
        : place(m, at, size * stretch, size, a + Math.PI + tilt, spec.pivot);
      if (contained(pose, shape)) stack.push(pose);
    }
  }
  return stack;
}

/**
 * Compact pocket-anchored seed trunk (zero tilt, strictly fine-verified).
 * Immediately builds a 13%–18% solid white spine inside ~55–65 layers for tight pockets
 * like `screenshotD`, giving `runPinwheelCascade` a huge launchpad instead of burning
 * 150 layers escaping a narrow orange triangle.
 */
export function buildPocketSeedTrunk(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  verifyFine: (stack: readonly Pose[]) => boolean,
  seed: number,
  towardEdge = false,
): { stack: Pose[]; eval: PinwheelVerifyResult } | null {
  const { focus, radius, polygon } = shape;
  if (cap < 1 || !polygon.length) return null;
  let polyCx = 0;
  let polyCy = 0;
  for (let i = 0; i < polygon.length; i++) {
    polyCx += polygon[i].x;
    polyCy += polygon[i].y;
  }
  polyCx /= polygon.length;
  polyCy /= polygon.length;
  let baseAng = Math.atan2(focus.y - polyCy, focus.x - polyCx);
  if (towardEdge) {
    let nearest = Infinity;
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i], b = polygon[(i + 1) % polygon.length];
      const hit = distancePointToSegmentSquared(focus.x, focus.y, a.x, a.y, b.x, b.y);
      if (hit.distSq < nearest) {
        nearest = hit.distSq;
        // The trunk grows along negative local x.
        baseAng = Math.atan2(focus.y - hit.projY, focus.x - hit.projX);
      }
    }
  }
  // Keep trunk balanced (<= 48 layers) so it reaches deep into the pocket while reserving 80%+ for wide zero-cyan slabs.
  const budget = Math.min(cap, cap <= 60 ? cap : Math.min(48, Math.max(24, Math.floor(cap * 0.24))));
  const gap = spec.baseGap;
  const dAngles = seed === 0 ? [0, 0.15, -0.15, 0.3, -0.3] : [0.22 * Math.sin(seed * 1.3), 0, -0.25, 0.25];
  const spans = [0.2, 0.28, 0.36, 0.44];
  if (shape.foci && shape.foci.length > 1) {
    const fit = 2 * radius / spec.effectiveLen;
    spans.push(fit * 0.9, fit * 0.7, fit * 0.5);
  }

  let best: { stack: Pose[]; eval: PinwheelVerifyResult } | null = null;
  for (const dA of dAngles) {
    const ang = baseAng + dA;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    for (const sp of spans) {
      for (const flip of [1, -1] as const) {
        const st: Pose[] = [];
        let off = -radius * 0.88;
        const tip = radius * 0.08;
        let curSy = sp;
        let curV = -sp * 0.5 * flip;
        const taper = spec.third ? 0.014 : 0.001;
        for (let i = 0; i < budget; i++) {
          const sx = Math.min(4.98, curSy * 4.93, (tip - off) / 12.6);
          if (sx < curSy * 0.201 || curSy < 0.015) break;
          const at = { x: focus.x + off * c - curV * s, y: focus.y + off * s + curV * c };
          const p = spec.third
            ? place(m, at, sx, curSy * flip, ang, spec.pivot)
            : place(m, at, curSy * flip, sx, ang + Math.PI / 2, spec.pivot);
          if (!contained(p, shape)) break;
          st.push(p);
          off -= gap * sx;
          if (spec.third) {
            const deltaHalfW = curSy * (spec.effectiveLen * 0.5) * taper;
            curV += deltaHalfW * flip;
            curSy *= 1 - taper;
          } else {
            curSy *= 0.999;
          }
        }
        if (!st.length) continue;
        st.reverse();
        const cv = verifyCoarse(st);
        if (!cv) continue;
        if ((!best || cv.coveredRatio > best.eval.coveredRatio) && verifyFine(st)) {
          best = { stack: st, eval: cv };
        }
      }
    }
  }
  return best;
}

export function buildMultiPocketSeedTrunks(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  verifyFine: (stack: readonly Pose[]) => boolean,
  seed: number,
): ReturnType<typeof buildPocketSeedTrunk> {
  const pockets = shape.foci;
  if (!pockets || pockets.length < 2) return null;
  const budget = Math.floor(Math.min(cap, 72) / pockets.length);
  if (!budget) return null;
  const trunks: Pose[][] = [];
  for (const pocket of pockets) {
    const local = { ...shape, ...pocket };
    const trunk = buildPocketSeedTrunk(local, m, spec, budget, verifyCoarse, verifyFine, seed, true)
      ?? buildPocketSeedTrunk(local, m, spec, budget, verifyCoarse, verifyFine, seed);
    if (trunk) trunks.push(trunk.stack);
  }
  return mergePocketTrunks(trunks, verifyCoarse, verifyFine);
}

// Let each disconnected pocket grow its own white area before the global
// greedy search. Only the candidate generator sees the restricted mask.
export function growPocketBranches(
  shape: Shape, m: Material, spec: WhiteMaterialSpec, cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  opts: PinwheelOptions,
) {
  const grid = shape.grid;
  const components = splitConnectedMask(grid, buildSinkMask(grid, null));
  if (components.length < 2 || !opts.verifyFine) return null;
  const budget = Math.min(32, Math.floor(cap / (2 * components.length)));
  if (budget < 8) return null;
  const trunks: Pose[][] = [];
  const pocketMask = new Uint8Array(grid.zone.length);
  for (const indices of components) {
    if (opts.abortCheck?.() || (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs)) return null;
    for (const i of indices) pocketMask[i] = 1;
    const branch = runPinwheelCascade([], null, shape, m, spec, budget, verifyCoarse, {
      ...opts, pocketMask, seedPerPocket: false, maxRounds: 2, onRound: undefined,
    });
    for (const i of indices) pocketMask[i] = 0;
    if (branch) trunks.push(branch.stack);
  }
  return mergePocketTrunks(trunks, verifyCoarse, opts.verifyFine);
}

function mergePocketTrunks(
  trunks: Pose[][],
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  verifyFine: (stack: readonly Pose[]) => boolean,
) {
  if (trunks.length < 2) return null;
  let best: ReturnType<typeof buildPocketSeedTrunk> = null;
  for (const stack of [trunks.flat(), trunks.slice().reverse().flat()]) {
    const ev = verifyCoarse(stack);
    if (ev && verifyFine(stack) && (!best || ev.coveredRatio > best.eval.coveredRatio)) {
      best = { stack, eval: ev };
    }
  }
  return best;
}

/**
 * Zero-tilt adaptive-width rim sweep (for `!concentrateCyan` coverage mode and `royal`).
 * Binary-searches `sy` per stroke so the leading white edge spans the full local width
 * while staying strictly contained inside the target polygon.
 */
export function buildRimSweep(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  gap: number,
  budget: number,
  flip: 1 | -1,
): Pose[] {
  if (budget < 1) return [];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const xs = shape.polygon.map((p) => p.x * c + p.y * s);
  const ys = shape.polygon.map((p) => p.y * c - p.x * s);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  const mid = (top + bottom) * 0.5;
  const effLen = spec.third ? 20.2 : 14.5;
  const depth = spec.third ? 13.0 : 14.8;
  const leadDiv = spec.third ? 2.8 : 1.5;
  const span = Math.min(4.99, Math.max(0.05, ((bottom - top) / effLen) * 0.96));

  const stack: Pose[] = [];
  let x = left + (right - left) * 0.08;
  for (let i = 0; i < budget; i++) {
    const sx = Math.min(4.99, (right - x) / depth, (x - left) / leadDiv, span * 4.94);
    if (sx < 0.005) break;
    const maxSpan = Math.min(span, sx * 4.94);
    const project = (sy: number) =>
      spec.third
        ? place(m, { x: x * c - mid * s, y: x * s + mid * c }, sx, sy * flip, angle, spec.pivot)
        : place(m, { x: x * c - mid * s, y: x * s + mid * c }, sy * flip, sx, angle + Math.PI / 2, spec.pivot);
    let pose = project(maxSpan);
    if (!contained(pose, shape)) {
      let lo = Math.max(0.005, sx / 4.94);
      const hi = maxSpan;
      pose = project(lo);
      if (!contained(pose, shape)) {
        x += sx * gap;
        continue;
      }
      let curHi = hi;
      for (let k = 0; k < 6; k++) {
        const midS = (lo + curHi) * 0.5;
        const probe = project(midS);
        if (contained(probe, shape)) {
          lo = midS;
          pose = probe;
        } else {
          curHi = midS;
        }
      }
    }
    stack.push(pose);
    x += sx * gap;
  }
  return stack;
}
