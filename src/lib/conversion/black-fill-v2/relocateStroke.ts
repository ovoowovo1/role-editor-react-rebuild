import { composite } from './compositor';
import { contourFit } from './contourFit';
import { layoutDictionary } from './layoutGenerator';
import { redistribute } from './layoutOptimizer';
import { measure } from './qualityValidator';
import type { Checkpoint, Material, Pose, Shape } from './types';

// Estimate the marginal cost of freeing a slot. Count new colour as
// additional damage so a tiny but essential closing stroke is protected.
export async function weakestSlot(stack: Pose[], shape: Shape, threshold: number, tick: Checkpoint) {
  const g = shape.grid,
    buf = new Uint8Array(g.zone.length * 4);
  const replay = (poses: Pose[]) => measure(composite(poses, g, buf.fill(0)), g, threshold);
  const before = replay(stack);
  let index = -1,
    lowest = Infinity;
  for (let i = 0; i < stack.length; i++) {
    const r = replay(stack.filter((_, j) => i !== j));
    const cost = (before.coveredRatio - r.coveredRatio) * g.total + 6 * Math.max(0, r.leakSamples - before.leakSamples);
    if (cost < lowest) {
      index = i;
      lowest = cost;
    }
    const pause = tick('optimize', 1);
    if (pause) await pause;
  }
  return index;
}

// Keep incomplete edits private. Only completed replacements of the
// original size are submitted to the full, independent validator.
export async function relocateStroke(
  stack: Pose[],
  shape: Shape,
  coarse: Shape,
  fine: Shape,
  pool: Material[],
  threshold: number,
  tick: Checkpoint,
  inspect: (poses: Pose[]) => Promise<unknown>,
  seed = 0
) {
  if (stack.length < 3) return;
  const slot = await weakestSlot(stack, fine, threshold, tick);
  const rest = stack.filter((_, i) => i !== slot);
  const fit = await contourFit(rest, coarse, threshold, tick, async () => {}, 2, 55, 37 + seed);
  const candidates: Pose[] = [];
  for (let j = 0; j < 7; j++) {
    candidates.push(...(await layoutDictionary(shape, pool.slice(0, 7), seed + j, tick)));
  }
  const check = async (p: Pose[]) => p.length === stack.length && inspect(p);
  const revised = await redistribute(fit, candidates, shape, threshold, stack.length, tick, check);
  if (revised.length === stack.length) await contourFit(revised, fine, threshold, tick, check, 2, 65, 17 + seed);
}
