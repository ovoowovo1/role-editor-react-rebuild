import { contained, footprint, place, sample, toWorld } from './compositor';
import { BLACK, isSolidBlack, type Verified } from './qualityValidator';
import { cell } from './shapeAnalysis';
import type { Checkpoint, Pose, Shape } from './types';
import type { Vec2 } from '../pinOutlineGeometry';

function read(p: Pose, point: Vec2, rgba: Float64Array) {
  const dx = point.x - p.x,
    dy = point.y - p.y;
  sample(p.m, (dx * p.cos + dy * p.sin) / p.sx - p.m.originX - 0.5, (dy * p.cos - dx * p.sin) / p.sy - p.m.originY - 0.5, rgba);
}

// Replay one texel in painter order with the compositor's per-layer rounding.
// This is a rejection filter. Only the full validator can accept a stack.
function probe(threshold: number) {
  const src = new Float64Array(4);
  return (stack: Pose[], point: Vec2, skip = -1) => {
    let r = 0,
      g = 0,
      b = 0,
      alpha = 0;
    for (let k = 0; k < stack.length; k++) {
      if (k === skip) continue;
      read(stack[k], point, src);
      if (src[3] <= 1.02) continue;
      const a = src[3] / 255,
        behind = (alpha / 255) * (1 - a),
        sum = a + behind;
      r = Math.round((src[0] * a + r * behind) / sum);
      g = Math.round((src[1] * a + g * behind) / sum);
      b = Math.round((src[2] * a + b * behind) / sum);
      alpha = Math.round(sum * 255);
    }
    return isSolidBlack(r, g, b, alpha, threshold);
  };
}

/** Points which would cease to be black if exactly one stroke disappeared.
 * Store a bounded, spatially spread set per layer, rather than N fine images. */
export async function criticalSamples(stack: Pose[], verified: Verified, threshold: number, tick: Checkpoint) {
  const { grid, mask } = verified;
  const hidden = new Uint8Array(mask.length);
  const black = probe(threshold);
  const constraints = stack.map(() => [] as Vec2[]);
  const counts = new Uint32Array(stack.length);
  for (let k = stack.length - 1; k >= 0; k--) {
    const points = constraints[k];
    footprint(stack[k], grid, (index, rgba) => {
      if (hidden[index] || !(mask[index] & BLACK)) return;
      if (rgba[3] >= 255) hidden[index] = 1;
      const point = cell(grid, index);
      if (black(stack, point, k)) return;
      const n = ++counts[k];
      if (n <= 32) points.push(point);
      else {
        // Deterministic reservoir with a retained first and last point.
        const slot = (((Math.imul(n, 2654435761) >>> 0) * n) / 4294967296) | 0;
        if (slot > 0 && slot < 31) points[slot] = point;
        points[31] = point;
      }
    });
    const pause = tick('optimize');
    if (pause) await pause;
  }
  function permits(trial: Pose[], start: number, end: number) {
    for (let k = start; k < end; k++) {
      if (trial.includes(stack[k])) continue;
      for (const point of constraints[k]) if (!black(trial, point)) return false;
    }
    return true;
  }
  return { constraints, counts, permits };
}

// When an edge is already flush, uniform growth spills. Grow towards a
// specific uncovered sample, anchoring the opposite side of the stroke.
export function* refits(p: Pose, holes: Vec2[], shape: Shape) {
  if (!holes.length) return;
  const center = toWorld(p, p.m.core);
  const rgba = new Float64Array(4);
  const dx = holes.reduce((v, h) => v + h.x - center.x, 0) / holes.length;
  const dy = holes.reduce((v, h) => v + h.y - center.y, 0) / holes.length;
  const u = dx * p.cos + dy * p.sin,
    v = dy * p.cos - dx * p.sin;
  const angle = (p.deg * Math.PI) / 180;
  for (const f of [0.004, 0.01, 0.02, 0.04, 0.08, 0.16, 0.32]) {
    for (const [x, y, shift, turn] of [
      [1, 0, 1, 0],
      [0, 1, 1, 0],
      [1, 1, 1, 0],
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [1, 1, 0, 0],
      [0, 0, 0, 1],
      [0, 0, 0, -1],
      [1, 1, 1, -1],
      [1, 1, 1, 1],
      [0, 0, 1, 0]
    ]) {
      const ax = shift * f * (x + y === 0 ? u : x * u);
      const ay = shift * f * (x + y === 0 ? v : y * v);
      const at = { x: center.x + p.cos * ax - p.sin * ay, y: center.y + p.sin * ax + p.cos * ay };
      const q = place(p.m, at, p.sx * (1 + x * f), p.sy * (1 + y * f), angle + turn * f);
      let fits = true;
      for (const h of holes) {
        read(q, h, rgba);
        if (rgba[3] <= 1.02) {
          fits = false;
          break;
        }
      }
      if (fits && contained(q, shape)) yield q;
    }
  }
}
