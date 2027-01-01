import { composite, toWorld } from './compositor';
import { contourFit } from './contourFit';
import { redistribute } from './layoutOptimizer';
import { measure } from './qualityValidator';
import { rimGaps, rimPoses } from './rimSearch';
import type { Checkpoint, Material, Pose, Shape } from './types';

// Estimate contribution in painter order, including tint and exposed background.
export async function contributions(stack: Pose[], shape: Shape, threshold: number, tick: Checkpoint) {
  const g = shape.grid,
    buf = new Uint8Array(g.zone.length * 4);
  function value(poses: Pose[]) {
    const pixels = composite(poses, g, buf.fill(0)),
      stats = measure(pixels, g, threshold);
    let exposure = 0;
    if (shape.contrast) for (let i = 0; i < g.zone.length; i++) exposure += Math.max(0, shape.contrast[i] * (1 - pixels[i * 4 + 3] / 255)) ** 2;
    return g.total * stats.coveredRatio - 4 * stats.leakSamples - 50 * exposure;
  }
  const baseline = value(stack),
    cost: number[] = [];
  for (let i = 0; i < stack.length; i++) {
    cost.push(baseline - value(stack.filter((_, j) => i !== j)));
    const pause = tick('optimize', 1);
    if (pause) await pause;
  }
  return cost;
}

export async function rebuildRim(
  stack: Pose[],
  shape: Shape,
  pool: Material[],
  threshold: number,
  tick: Checkpoint,
  inspect: (poses: Pose[]) => Promise<unknown>,
  round: number
) {
  const seed = 1331 + round * 407;
  const cost = await contributions(stack, shape, threshold, tick);
  const modes = [1, 2, 3, 5, 6];
  const n = Math.min(stack.length, modes[round % modes.length]);
  const sorted = stack.map((_, i) => i).sort((a, b) => cost[a] - cost[b]);
  const index = sorted[Math.floor(round / modes.length) % Math.min(6, stack.length)];
  const pos = stack.map(p => toWorld(p, p.m.core)),
    c = pos[index];
  const dist = (j: number) => Math.hypot(pos[j].x - c.x, pos[j].y - c.y);
  const near = sorted.sort((a, b) => dist(a) - dist(b)).slice(0, n);
  // Free one slot inside a three- or five-stroke patch, then spend it
  // on the largest remaining gap. No intermediate deletion is published.
  const compress = n === 3 || n === 5;
  let work = stack.slice();
  if (compress) work.splice(index, 1);
  else if (n === 2 || n === 6) {
    const ids = near.slice().sort((a, b) => a - b);
    for (let j = 0; j < n; j++) work[ids[j]] = stack[ids[(j + 1) % n]];
  }
  const active = new Set(near.filter(i => !compress || i !== index).map(i => (compress && i > index ? i - 1 : i)));
  const gaps = rimGaps(work, shape, threshold);
  const poses: Pose[] = [];
  for (let j = 0; j < 10; j++) {
    poses.push(...rimPoses(shape, gaps, pool.slice(0, 10), seed + j * 137, 1400));
    const pause = tick('layout', 1400);
    if (pause) await pause;
  }
  const check = async (a: Pose[]) => {
    if (a.length === stack.length) await inspect(a);
  };
  work = await contourFit(work, shape, threshold, tick, check, 2, 55, seed, { poses, seed }, active);
  if (compress) work = await redistribute(work, poses, shape, threshold, stack.length, tick, check);
  if (work.length !== stack.length) return stack;
  return contourFit(work, shape, threshold, tick, check, 1, 55, seed + 1);
}
