import { contained, place, toWorld } from './compositor';
import type { ThirdBackend } from './thirdGpu';
import { packPoses } from './thirdGpu';
import type { Score } from './thirdOptimize';
import type { Grid, Pose, Shape } from './types';
import { swapGaps } from './whiteSwapGaps';

// Use identical stratified samples for every proposal. This score orders
// trials only; the editor verifier still checks every changed tile at 8x.
export async function whiteSwapTrials(
  stack: Pose[],
  shape: Shape,
  g: Grid,
  cells: Uint8Array,
  score: Score,
  round: number,
  checkpoint: () => Promise<boolean>,
  backend?: ThirdBackend
) {
  const n = stack.length;
  if (n < 2) return [];
  const seed = 1937 + round * 113;
  const packed = packPoses(stack.slice().reverse());
  const cost = await score(packed, n, 6, seed, -1);
  const donors = stack.map((_, i) => i).sort((a, b) => cost[6 * (n - a) - 1] - cost[6 * (n - b) - 1]);
  const third = stack[0].m.part.code === 'third_deco_45';
  const pivot = third ? { x: -5.5, y: 0 } : { x: 0, y: 7.5 };
  const tips = stack.map(p => toWorld(p, pivot));
  const sorted = await swapGaps(g, cells, backend);
  const edges = sorted.filter(h => h.edge),
    inside = sorted.filter(h => !h.edge);
  const measure = async (p: Float32Array) => {
    const values = await score(p, n, 6, seed, -2);
    let missing = 0,
      tint = 0;
    for (let i = 0; i < n; i++) {
      missing += values[6 * i + 3];
      tint += values[6 * i + 2];
    }
    return missing + 8 * tint;
  };
  const baseline = await measure(packed);
  const choices: { trial: Pose[]; gain: number; anchor: number }[] = [];
  for (let j = 0; j < 96 && sorted.length; j++) {
    if (j % 6 === 0 && !(await checkpoint())) return [];
    const group = j % 2 ? inside : edges;
    const list = group.length ? group : sorted;
    const h = list[(Math.floor(j / 6) + round * 11) % list.length];
    const { x, y } = h;
    const d = tips.map(p => (p.x - x) ** 2 + (p.y - y) ** 2);
    const anchor = stack.map((_, i) => i).sort((a, b) => d[a] - d[b])[((j % 6) >> 1) % n];
    const p = stack[anchor],
      tip = tips[anchor];
    const donor = donors[(j + round) % Math.min(12, n)];
    const swap = j % 4 < 2 && donor !== anchor;
    const dx = x - tip.x,
      dy = y - tip.y;
    const length = Math.max(0.001, Math.hypot(dx, dy));
    const shift = Math.min(1, ((swap ? 0.16 : 0.045) * (0.5 + (j % 3) * 0.5)) / length);
    const q = place(p.m, { x: tip.x + shift * dx, y: tip.y + shift * dy }, p.sx, p.sy, (p.deg * Math.PI) / 180, pivot);
    if (!contained(q, shape)) continue;
    const trial = stack.slice();
    if (swap) {
      trial.splice(donor, 1);
      trial.splice(anchor - Number(donor < anchor), 0, q);
    } else trial[anchor] = q;
    const gain = baseline - (await measure(packPoses(trial.slice().reverse())));
    if (gain > 0) choices.push({ trial, gain, anchor });
  }
  const used = new Set<number>();
  return choices
    .sort((a, b) => b.gain - a.gain)
    .filter(c => {
      if (used.has(c.anchor)) return false;
      used.add(c.anchor);
      return true;
    })
    .slice(0, 8)
    .map(c => c.trial);
}
