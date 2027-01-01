import { contained, footprint, place, toWorld } from './compositor';
import { slideAlongEdge } from './edgeContact';
import { paint } from './layoutOptimizer';
import { BLACK_CHROMA_LIMIT, backdropBlendPenalty, LEAK_BRIGHTNESS_PAD, LEAK_CHROMA_LIMIT } from './qualityValidator';
import { fitRim, type RimFit } from './rimSearch';
import type { Checkpoint, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

// Approximate the validator with a ramp around its alpha cutoff. Contrast is
// measured against the same underlay even when refining a smaller patch.
function merit(r: number, g: number, b: number, a: number, limit: number, contrast: number, penalty: number, bg?: Float32Array, k = 0) {
  const hi = Math.max(r, g, b),
    chroma = hi - Math.min(r, g, b);
  const bad = Math.max(hi - (limit + LEAK_BRIGHTNESS_PAD) * a, chroma - LEAK_CHROMA_LIMIT * a);
  if (a > 0.09 && bad > 0) return -penalty * Math.min(1, 0.15 + bad / 9);
  const solid = Math.min(1, Math.max(0, (a - 0.918) / 0.078));
  return 0.12 * a + 0.88 * solid - 35 * backdropBlendPenalty(r, g, b, a, limit, contrast, bg, k) - 0.02 * Math.max(0, chroma - BLACK_CHROMA_LIMIT * a);
}

export async function contourFit(
  input: Pose[],
  shape: Shape,
  threshold: number,
  tick: Checkpoint,
  inspect: (stack: Pose[]) => Promise<unknown>,
  sweeps = 3,
  penalty = 16,
  contactSeed?: number,
  rim?: RimFit,
  active?: ReadonlySet<number>
) {
  const stack = input.slice(),
    g = shape.grid;
  const wasm = getBlackFillWasmSync();
  const base = wasm ? new Float32Array(0) : new Float32Array(g.zone.length);
  for (let round = 0; round < sweeps; round++) {
    const under: Float32Array[] = [];
    let upper = new Float32Array(0);
    let gridId = -1;
    if (wasm) {
      gridId = wasm.ensureShapeGeom(shape);
      wasm.optPrepareSweep(shape, stack);
    } else {
      let buffer = new Float32Array(g.zone.length * 4);
      for (const p of stack) {
        under.push(buffer);
        buffer = buffer.slice();
        paint(buffer, p, g, false);
      }
      upper = new Float32Array(buffer.length);
    }
    for (let k = stack.length - 1; k >= 0; k--) {
      if (active && !active.has(k)) {
        if (wasm) wasm.optCommitLayer(gridId, stack[k]);
        else paint(upper, stack[k], g, true);
        continue;
      }
      let score: (p: Pose) => number;
      if (wasm) {
        wasm.optSetLayer(gridId, k, threshold, penalty, 1);
        score = (p: Pose) => wasm.optEvalPose(gridId, p);
      } else {
        const below = under[k];
        for (let i = 0; i < base.length; i++)
          if (g.zone[i] === 1) {
            const j = i * 4,
              t = 1 - upper[j + 3];
            base[i] = merit(
              upper[j] + below[j] * t,
              upper[j + 1] + below[j + 1] * t,
              upper[j + 2] + below[j + 2] * t,
              upper[j + 3] + below[j + 3] * t,
              threshold,
              shape.contrast?.[i] ?? 0,
              penalty,
              shape.backdropRgba,
              j
            );
          }
        score = (p: Pose) => {
          let gain = 0;
          footprint(
            p,
            g,
            (i, c) => {
              if (g.zone[i] !== 1) return;
              const j = i * 4,
                t = 1 - upper[j + 3],
                s = (t * c[3]) / 255,
                u = t - s;
              gain +=
                merit(
                  upper[j] + s * c[0] + u * below[j],
                  upper[j + 1] + s * c[1] + u * below[j + 1],
                  upper[j + 2] + s * c[2] + u * below[j + 2],
                  upper[j + 3] + s + u * below[j + 3],
                  threshold,
                  shape.contrast?.[i] ?? 0,
                  penalty,
                  shape.backdropRgba,
                  j
                ) - base[i];
            },
            upper
          );
          return gain;
        };
      }
      const origin = rim ? await fitRim(stack[k], rim, k, score, tick) : stack[k];
      let best = contactSeed === undefined ? origin : await slideAlongEdge(origin, shape, score, tick, contactSeed + 997 * round + 7 * k);
      if (wasm) {
        best = wasm.optSearchContourLayer(gridId, best).pose;
        const pause = tick('optimize', 34);
        if (pause) await pause;
      } else {
        let value = score(best);
        for (const f of [0.12, 0.06, 0.03, 0.015, 0.007, 0.003]) {
          for (let step = 0; step < 3; step++) {
            const p = best,
              center = toWorld(p, p.m.core);
            const unit = Math.sqrt(p.m.area * Math.abs(p.sx * p.sy)) * f;
            const test = (x: number, y: number, a: number, w: number, h: number) => {
              const q = place(p.m, { x: center.x + x * unit, y: center.y + y * unit }, p.sx * (1 + w * f), p.sy * (1 + h * f), (p.deg * Math.PI) / 180 + a * f);
              if (!contained(q, shape)) return;
              const v = score(q);
              if (v > value + 0.001) {
                value = v;
                best = q;
              }
            };
            for (const d of [-1, 1]) {
              test(0, 0, d, 0, 0);
              test(0, 0, 0, d, 0);
              test(0, 0, 0, 0, d);
              test(0, 0, 0, d, d);
              test(0, d, 0, 0, 0);
              for (const e of [-1, 0, 1]) {
                test(d, e, 0, 0, 0);
                test(d / 2, e / 2, 0, 1, 1);
                test(e / 2, d / 2, d, 0, 0);
                test(d / 2, e / 2, -d, 0, 0);
              }
            }
            const pause = tick('optimize', 34);
            if (pause) await pause;
            if (best === p) break;
          }
        }
      }
      stack[k] = best;
      if (wasm) wasm.optCommitLayer(gridId, best);
      else paint(upper, best, g, true);
    }
    await inspect(stack.slice());
  }
  return stack;
}
