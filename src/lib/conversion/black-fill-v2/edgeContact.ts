import { contained, place, toWorld } from './compositor';
import { randomSource } from './layoutGenerator';
import type { Checkpoint, Pose, Shape } from './types';

// Perturb centres parallel to the nearest edge, then solve for the largest
// legal scale. Independent changes of x/y/angle often get stuck at contact.
export async function slideAlongEdge(initial: Pose, shape: Shape, score: (p: Pose) => number, tick: Checkpoint, seed: number) {
  let best = initial,
    high = score(best);
  const point = toWorld(best, best.m.core);
  let nearest = Infinity,
    angle = 0;
  for (const edge of shape.outline) {
    const d = Math.hypot(point.x - edge.point.x, point.y - edge.point.y);
    if (d < nearest) {
      nearest = d;
      angle = edge.angle;
    }
  }
  const width = Math.sqrt(initial.m.area * Math.abs(initial.sx * initial.sy));
  if (nearest > width * 1.6) return initial;
  const c = Math.cos(angle),
    s = Math.sin(angle),
    random = randomSource(seed);
  for (const step of [0.18, 0.08, 0.032, 0.012, 0.004]) {
    const p = best,
      center = toWorld(p, p.m.core);
    for (let i = 0; i < 32; i++) {
      const along = (2 * random() - 1) * step * width;
      const inward = (random() - 0.5) * step * width;
      const pos = { x: center.x + along * c - inward * s, y: center.y + along * s + inward * c };
      const aspect = Math.exp((2 * random() - 1) * step);
      const theta = (p.deg * Math.PI) / 180 + (2 * random() - 1) * step * 1.6;
      const at = (r: number) => place(p.m, pos, p.sx * r * aspect, (p.sy * r) / aspect, theta);
      let lo = 1 - step * 2,
        hi = 1 + step * 2;
      if (!contained(at(lo), shape)) continue;
      for (let j = 0; j < 8; j++) {
        const mid = (lo + hi) / 2;
        if (contained(at(mid), shape)) lo = mid;
        else hi = mid;
      }
      const q = at(lo),
        value = score(q);
      if (value > high + 0.001) {
        high = value;
        best = q;
      }
      if (i % 8 === 0) {
        const pause = tick('optimize', 8);
        if (pause) await pause;
      }
    }
  }
  return best;
}
