import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { contained, footprint, place, toWorld } from './compositor';
import { seamPoses, transformed } from './layoutGenerator';
import { backdropBlendPenalty, LEAK_BRIGHTNESS_PAD } from './qualityValidator';
import type { Checkpoint, Grid, Material, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

// Premultiplied preview caches. The layers above a changed interval stay fixed,
// so each pose trial needs only its own footprint, not a full stack replay.
export function paint(dst: Float32Array, p: Pose, g: Grid, under: boolean) {
  footprint(p, g, (i, c) => {
    const j = 4 * i,
      a = c[3] / 255;
    const src = under ? a * (1 - dst[j + 3]) : a,
      keep = under ? 1 : 1 - a;
    for (let k = 0; k < 3; k++) dst[j + k] = c[k] * src + dst[j + k] * keep;
    dst[j + 3] = src + dst[j + 3] * keep;
  });
}

function utility(r: number, g: number, b: number, a: number, threshold: number, weight: number, contrast: number, penalty: number, bg?: Float32Array, k = 0) {
  const hi = Math.max(r, g, b),
    chroma = hi - Math.min(r, g, b);
  const bad = Math.max(hi - (threshold + LEAK_BRIGHTNESS_PAD) * a, chroma - 14 * a);
  if (bad > 0 && a > 0.32) return -Math.min(30, bad * 1.4 + 4);
  return -penalty * backdropBlendPenalty(r, g, b, a, threshold, contrast, bg, k) + weight * (0.5 * a + 0.5 * Math.min(1, Math.max(0, (a - 0.8) / 0.17)));
}

function objective(shape: Shape, above: Float32Array, below: Float32Array, threshold: number, penalty = 65) {
  const { grid, distance } = shape;
  const base = new Float32Array(grid.zone.length);
  const weight = new Float32Array(grid.zone.length);
  for (let i = 0; i < base.length; i++)
    if (grid.zone[i] === 1) {
      const j = 4 * i,
        t = 1 - above[j + 3];
      weight[i] = 0.35 + Math.min(0.95, distance[i] / grid.step / 3);
      base[i] = utility(
        above[j] + t * below[j],
        above[j + 1] + t * below[j + 1],
        above[j + 2] + t * below[j + 2],
        above[j + 3] + t * below[j + 3],
        threshold,
        weight[i],
        shape.contrast?.[i] ?? 0,
        penalty,
        shape.backdropRgba,
        j
      );
    }
  return (p: Pose) => {
    let gain = 0;
    footprint(
      p,
      grid,
      (i, c) => {
        const j = i * 4;
        if (!weight[i]) return;
        const a = c[3] / 255,
          t = 1 - above[j + 3],
          s = a * t,
          u = t - s;
        gain +=
          utility(
            above[j] + c[0] * s + below[j] * u,
            above[j + 1] + c[1] * s + below[j + 1] * u,
            above[j + 2] + c[2] * s + below[j + 2] * u,
            above[j + 3] + s + below[j + 3] * u,
            threshold,
            weight[i],
            shape.contrast?.[i] ?? 0,
            penalty,
            shape.backdropRgba,
            j
          ) - base[i];
      },
      above
    );
    return gain;
  };
}

/** Optimize an entire layout in coupled sweeps, from the closure back to the
 * contour. Each move accounts for the colours it reveals in every lower layer. */
export async function optimizeLayout(
  initial: Pose[],
  shape: Shape,
  threshold: number,
  tick: Checkpoint,
  inspect: (stack: Pose[]) => Promise<unknown>,
  sweeps = 3,
  penalty = 65,
  minScale = ORIGINAL_DECO_MIN_SCALE
) {
  let stack = initial.slice();
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const { grid } = shape;
  const wasm = getBlackFillWasmSync();
  for (let pass = 0; pass < sweeps; pass++) {
    const buffers: Float32Array[] = [];
    let above: Float32Array = new Float32Array(0);
    let gridId = -1;
    if (wasm) {
      gridId = wasm.ensureShapeGeom(shape);
      wasm.optPrepareSweep(shape, stack);
    } else {
      let lower = new Float32Array(grid.zone.length * 4);
      for (const pose of stack) {
        buffers.push(lower);
        lower = lower.slice();
        paint(lower, pose, grid, false);
      }
      above = new Float32Array(lower.length);
    }
    const result: Pose[] = [];
    for (let i = stack.length - 1; i >= 0; i--) {
      let best: Pose;
      let score: number;
      if (wasm) {
        wasm.optSetLayer(gridId, i, threshold, penalty, 0);
        const found = wasm.optSearchLayoutLayer(gridId, stack[i]);
        best = found.pose;
        score = found.score;
      } else {
        const evaluate = objective(shape, above, buffers[i], threshold, penalty);
        best = stack[i];
        score = evaluate(best);
        for (const f of penalty > 65 ? [0.11, 0.055, 0.028, 0.014, 0.007, 0.003] : [0.16, 0.075, 0.032, 0.014]) {
          const anchor = best;
          const center = toWorld(anchor, anchor.m.core);
          const step = Math.sqrt(anchor.m.area * Math.abs(anchor.sx * anchor.sy)) * f;
          const test = (p: Pose) => {
            if (!contained(p, shape)) return;
            const value = evaluate(p);
            if (value > score + 0.001) {
              best = p;
              score = value;
            }
          };
          for (const sign of [-1, 1]) {
            test(transformed(anchor, 0, 0, f * sign, 1));
            test(transformed(anchor, 0, 0, 0, 1 + f * sign));
            test(place(anchor.m, center, anchor.sx * (1 + f * sign), anchor.sy, (anchor.deg * Math.PI) / 180));
            test(place(anchor.m, center, anchor.sx, anchor.sy * (1 + f * sign), (anchor.deg * Math.PI) / 180));
            for (const d of [-1, 0, 1]) test(transformed(anchor, step * sign, step * d, 0, 1));
            test(transformed(anchor, 0, step * sign, 0, 1));
            if (penalty > 65) {
              for (const dx of [-1, 1]) {
                test(transformed(anchor, (step * dx) / 2, (step * sign) / 2, 0, 1 + f));
                test(transformed(anchor, (step * dx) / 2, (step * sign) / 2, f * sign, 1));
              }
            }
          }
        }
      }
      if (Math.min(Math.abs(best.sx), Math.abs(best.sy)) < floorScale) {
        best = stack[i];
        if (wasm) score = wasm.optEvalPose(gridId, best);
      }
      // Discard a stroke only in this tentative layout. The complete revised
      // sequence still needs an independent fine-grid audit to become best.
      if (score > 0.025 || i === stack.length - 1 || (result.length === 0 && i === 0)) {
        result.push(best);
        if (wasm) wasm.optCommitLayer(gridId, best);
        else paint(above, best, grid, true);
      }
      const pause = tick('optimize', penalty > 65 ? 120 : 64);
      if (pause) await pause;
    }
    stack = result.reverse();
    await inspect(stack);
  }
  return stack;
}

/** Start from a denser plan and remove the least valuable marginal strokes.
 * Evaluate each removal in its actual painter order. Re-fit the surviving
 * neighbourhood rather than assuming coverage counts are additive. */
export async function repack(
  input: Pose[],
  limit: number,
  shape: Shape,
  threshold: number,
  tick: Checkpoint,
  inspect: (stack: Pose[]) => Promise<unknown>,
  penalty = 65,
  minScale = ORIGINAL_DECO_MIN_SCALE,
  dropIndices?: ReadonlySet<number>
) {
  let stack = input.slice();
  if (dropIndices?.size) {
    const filtered: Pose[] = [];
    for (let i = 0; i < stack.length; i++) {
      if (!dropIndices.has(i)) filtered.push(stack[i]);
    }
    if (filtered.length > 0) stack = filtered;
  }
  const { grid } = shape;
  const wasm = getBlackFillWasmSync();
  while (stack.length > limit) {
    let remove = -1;
    if (wasm) {
      remove = wasm.optRepackFindWorst(shape, stack, threshold, penalty).index;
      const pause = tick('optimize', stack.length);
      if (pause) await pause;
    } else {
      const before: Float32Array[] = [];
      let lower = new Float32Array(grid.zone.length * 4);
      for (const pose of stack) {
        before.push(lower);
        lower = lower.slice();
        paint(lower, pose, grid, false);
      }
      const above = new Float32Array(lower.length);
      let least = Infinity;
      for (let i = stack.length - 1; i >= 0; i--) {
        const cost = objective(shape, above, before[i], threshold, penalty)(stack[i]);
        if (cost < least) {
          least = cost;
          remove = i;
        }
        paint(above, stack[i], grid, true);
        const pause = tick('optimize', 1);
        if (pause) await pause;
      }
    }
    if (remove < 0) break;
    stack.splice(remove, 1);
  }
  await inspect(stack);
  return optimizeLayout(stack, shape, threshold, tick, inspect, 2, penalty, minScale);
}
// A high-contrast seam can be narrow enough to contribute almost nothing to
// area coverage. Redistribute a weak stroke rather than buying more layers.
export async function redistribute(
  input: Pose[],
  dictionary: Pose[],
  shape: Shape,
  threshold: number,
  budget: number,
  tick: Checkpoint,
  inspect: (stack: Pose[]) => Promise<unknown>
) {
  const { grid } = shape;
  const wasm = getBlackFillWasmSync();
  let stack = input.slice();
  if (!dictionary.length) return stack;
  const empty = wasm ? new Float32Array(0) : new Float32Array(grid.zone.length * 4);
  for (let round = 0; round < 8; round++) {
    let least = 0,
      remove = -1;
    if (stack.length >= budget) {
      if (wasm) {
        const worst = wasm.optRepackFindWorst(shape, stack, threshold, 65);
        remove = worst.index;
        least = worst.cost;
      } else {
        const before: Float32Array[] = [];
        let lower = empty;
        for (const pose of stack) {
          before.push(lower);
          lower = lower.slice();
          paint(lower, pose, grid, false);
        }
        const above = empty.slice();
        least = Infinity;
        for (let i = stack.length - 1; i >= 0; i--) {
          const cost = objective(shape, above, before[i], threshold)(stack[i]);
          if (cost < least) {
            least = cost;
            remove = i;
          }
          paint(above, stack[i], grid, true);
        }
      }
    }
    const rest = stack.filter((_, i) => i !== remove);
    let best: Pose | null = null,
      score = least;
    if (wasm) {
      const gridId = wasm.optPrepareSweep(shape, rest.length ? rest : [dictionary[0]]);
      for (let i = rest.length - 1; i >= 0; i--) wasm.optCommitLayer(gridId, rest[i]);
      wasm.optSetLayer(gridId, 0, threshold, 65, 0);
      for (const p of dictionary) {
        const value = wasm.optEvalPose(gridId, p);
        if (value > score + 0.05) {
          best = p;
          score = value;
        }
        const pause = tick('optimize', 1);
        if (pause) await pause;
      }
    } else {
      const top = empty.slice();
      for (const p of rest) paint(top, p, grid, false);
      const evaluate = objective(shape, top, empty, threshold);
      for (const p of dictionary) {
        const value = evaluate(p);
        if (value > score + 0.05) {
          best = p;
          score = value;
        }
        const pause = tick('optimize', 1);
        if (pause) await pause;
      }
    }
    if (!best) break;
    stack = [best, ...rest];
    await inspect(stack);
  }
  return stack;
}
export async function sealBackdrop(
  input: Pose[],
  shape: Shape,
  pool: Material[],
  threshold: number,
  budget: number,
  tick: Checkpoint,
  inspect: (stack: Pose[]) => Promise<unknown>
) {
  const stack = input.slice();
  const { grid } = shape;
  const wasm = getBlackFillWasmSync();
  const empty = new Float32Array(grid.zone.length * 4);
  for (let round = 0; round < 5; round++) {
    const top = empty.slice();
    for (const p of stack) paint(top, p, grid, false);
    const options = await seamPoses(shape, pool, top, 104729 + round, tick);
    if (!options.length) break;
    let best: Pose | null = null,
      gain = 0;
    if (wasm && stack.length > 0) {
      const gridId = wasm.optPrepareSweep(shape, stack);
      for (let i = stack.length - 1; i >= 0; i--) wasm.optCommitLayer(gridId, stack[i]);
      wasm.optSetLayer(gridId, 0, threshold, 4500, 0);
      for (const p of options) {
        const value = wasm.optEvalPose(gridId, p);
        if (value > gain) {
          best = p;
          gain = value;
        }
        const pause = tick('optimize', 1);
        if (pause) await pause;
      }
    } else {
      const evaluate = objective(shape, top, empty, threshold, 4500);
      for (const p of options) {
        const value = evaluate(p);
        if (value > gain) {
          best = p;
          gain = value;
        }
        const pause = tick('optimize', 1);
        if (pause) await pause;
      }
    }
    if (!best) break;
    stack.unshift(best);
    if (stack.length <= budget) await inspect(stack);
  }
  if (stack.length > budget) await repack(stack, budget, shape, threshold, tick, inspect, 4500);
}
