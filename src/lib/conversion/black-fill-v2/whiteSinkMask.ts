import { buildSinkMaskWasm, findSinkRectsWasm, splitConnectedMaskWasm } from './wasmKernel';
import type { Vec2 } from '../pinOutlineGeometry';
import type { Grid } from './types';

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
export function polygonChordV(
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

