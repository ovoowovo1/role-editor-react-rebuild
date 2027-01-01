import { contained, footprint, place, toWorld } from './compositor';
import { nearestFocus, nearestPocket } from './shapeAnalysis';
import { getBlackFillWasmSync } from './wasmKernel';
import type { Grid, Pose, Shape } from './types';

/** A contraction is planned in the forward painter direction. All intermediate
 * cores may be visible. The dump constrains the last layer, never the first. */
export function contract(base: Pose, shape: Shape, ratio = base.m.ratio): Pose[] {
  const stack = [base],
    m = base.m;
  if (!m.colorArea || ratio >= 1) return stack;
  const { focus, radius } = nearestPocket(toWorld(base, m.core), shape);
  for (let i = 1; i <= 48; i++) {
    const prev = stack[stack.length - 1];
    if (Math.abs(prev.sx * prev.sy) * m.colorArea < radius ** 2 * 0.65) break;
    const s = ratio ** i;
    const next = place(m, focus, base.sx * s, base.sy * s, (base.deg * Math.PI) / 180, m.pivot);
    if (!contained(next, shape) || (prev.sx === next.sx && prev.sy === next.sy)) break;
    stack.push(next);
  }
  return stack;
}

export function pop(v: number) {
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Local bit stamps are cached only for this dictionary. No coarse mask is a
 * certificate: legal solutions always pass through the full RGBA compositor. */
export interface Stamp {
  pose: Pose;
  words: Int32Array;
  solid: Int32Array;
  tint: Int32Array;
  area: number;
  inward: number;
}
export function stamp(pose: Pose, shape: Shape, threshold: number): Stamp {
  const wasm = getBlackFillWasmSync();
  if (wasm) {
    const s = wasm.stamp(pose, shape, threshold);
    return { pose, words: s.words, solid: s.solid, tint: s.tint, area: s.area, inward: s.inward };
  }
  const grid = shape.grid;
  const size = Math.ceil(grid.zone.length / 32);
  const solid = new Int32Array(size),
    tint = new Int32Array(size);
  let area = 0,
    dist = 0,
    colors = 0;
  footprint(pose, grid, (i, c) => {
    if (grid.zone[i] !== 1) return;
    if (c[3] >= 245) {
      solid[i >>> 5] |= 1 << (i & 31);
      area++;
    }
    const hi = Math.max(c[0], c[1], c[2]);
    if (c[3] >= 38 && (hi > threshold + 3 || hi - Math.min(c[0], c[1], c[2]) > 11)) {
      tint[i >>> 5] |= 1 << (i & 31);
      const px = grid.x + ((i % grid.width) + 0.5) * grid.step;
      const py = grid.y + (Math.floor(i / grid.width) + 0.5) * grid.step;
      const focus = nearestFocus({ x: px, y: py }, shape);
      const dx = px - focus.x;
      const dy = py - focus.y;
      dist += dx * dx + dy * dy;
      colors++;
    }
  });
  const indices: number[] = [];
  for (let j = 0; j < size; j++) if (solid[j] || tint[j]) indices.push(j);
  return {
    pose,
    words: Int32Array.from(indices),
    solid: Int32Array.from(indices, i => solid[i]),
    tint: Int32Array.from(indices, i => tint[i]),
    area,
    inward: 1 - Math.min(1, Math.sqrt(dist / Math.max(1, colors)) / shape.extent)
  };
}

export function flatten(under: Int32Array, s: Stamp) {
  const out = under.slice();
  for (let i = 0; i < s.words.length; i++) out[s.words[i]] |= s.solid[i];
  return out;
}

export function innerMask(stack: Pose[], shape: Shape, threshold: number) {
  let mask: Int32Array = new Int32Array(Math.ceil(shape.grid.zone.length / 32));
  for (const p of stack) mask = flatten(mask, stamp(p, shape, threshold));
  return mask;
}
export function edgeMask(shape: Shape) {
  const mask = new Int32Array(Math.ceil(shape.grid.zone.length / 32));
  for (let i = 0; i < shape.distance.length; i++) if (shape.distance[i] < shape.grid.step * 4) mask[i >>> 5] |= 1 << (i & 31);
  return mask;
}

/** Connect a residual colour component to the terminal contraction using
 * whole strokes, including ones that introduce a different colour core. */
export function debtOf(s: Stamp, terminal: Int32Array, previous?: Int32Array) {
  const mask = previous?.slice() ?? new Int32Array(terminal.length);
  for (let k = 0; k < s.words.length; k++) {
    const i = s.words[k];
    mask[i] = (mask[i] & ~s.solid[k]) | (s.tint[k] & ~terminal[i]);
  }
  return mask;
}

export interface Debt {
  bits: Int32Array;
  count: number;
  cx: number;
  cy: number;
  span: number;
}
export function groupDebt(bits: Int32Array, grid: Grid): Debt[] {
  const left = bits.slice(),
    groups: Debt[] = [];
  for (let w = 0; w < left.length; w++)
    while (left[w]) {
      const i = 32 * w + 31 - Math.clz32(left[w]);
      const queue = [i],
        group = new Int32Array(bits.length);
      left[w] &= ~(1 << (i & 31));
      let sx = 0,
        sy = 0,
        x0 = Infinity,
        x1 = 0,
        y0 = Infinity,
        y1 = 0;
      for (let k = 0; k < queue.length; k++) {
        const v = queue[k],
          x = v % grid.width,
          y = Math.floor(v / grid.width);
        group[v >>> 5] |= 1 << (v & 31);
        sx += x;
        sy += y;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
        for (let dy = -grid.width; dy <= grid.width; dy += grid.width)
          for (let dx = -1; dx <= 1; dx++) {
            const n = v + dy + dx,
              bit = 1 << (n & 31);
            if (left[n >>> 5] & bit) {
              left[n >>> 5] &= ~bit;
              queue.push(n);
            }
          }
      }
      groups.push({
        bits: group,
        count: queue.length,
        cx: grid.x + (sx / queue.length + 0.5) * grid.step,
        cy: grid.y + (sy / queue.length + 0.5) * grid.step,
        span: grid.step * Math.hypot(x1 - x0 + 1, y1 - y0 + 1)
      });
    }
  return groups.sort((a, b) => b.count - a.count);
}
