import { composite, contained, place, toWorld } from './compositor';
import { randomSource } from './layoutGenerator';
import { BLACK, measure } from './qualityValidator';
import type { Checkpoint, Material, Pose, Shape } from './types';

type Gap = { x: number; y: number; angle: number; span: number; priority: number };

// Follow the ordered outline. A missed inward ray belongs to the same gap
// as its neighbour until a covered ray or a sharp turn splits the run.
export function rimGaps(stack: Pose[], shape: Shape, threshold: number): Gap[] {
  const { grid: g, outline } = shape,
    mask = new Uint8Array(g.zone.length);
  measure(composite(stack, g), g, threshold, mask);
  const samples = outline.map(({ point: p, angle, bend }) => {
    let missed = 0;
    for (let i = 0; i < 9; i++) {
      const d = (shape.extent * (i + 0.5)) / 208;
      const x = Math.floor((p.x - d * Math.sin(angle) - g.x) / g.step);
      const y = Math.floor((p.y + d * Math.cos(angle) - g.y) / g.step);
      const j = x + g.width * y;
      if (g.zone[j] !== 1) continue;
      if (mask[j] & BLACK) break;
      missed++;
    }
    return { ...p, angle, bend, missed };
  });
  if (!samples.length) return [];
  const groups: Gap[] = [];
  let start = 0;
  for (let i = 1; i < samples.length; i++) if (samples[i].missed < samples[start].missed) start = i;
  const seq = samples.slice(start).concat(samples.slice(0, start));
  for (let i = 0; i < seq.length; ) {
    const a = seq[i++];
    if (!a.missed) continue;
    let b = a,
      weight = a.missed,
      turn = Math.abs(a.bend),
      count = 1;
    while (i < seq.length && seq[i].missed && count < 8 && Math.cos(seq[i].angle - a.angle) > 0.8) {
      b = seq[i++];
      weight += b.missed;
      turn += Math.abs(b.bend);
      count++;
    }
    const span = Math.hypot(b.x - a.x, b.y - a.y) + shape.extent / 36;
    const angle = count > 1 ? Math.atan2(b.y - a.y, b.x - a.x) : a.angle;
    groups.push({
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      span,
      angle,
      priority: weight * (1 + 0.2 * turn) * Math.sqrt(span)
    });
  }
  return groups.sort((a, b) => b.priority - a.priority);
}

// Align both ends of a support chord with a gap. Signed aspect ratios
// include reflected sprites. The entire hull still has to fit.
export function rimPoses(shape: Shape, gaps: Gap[], pool: Material[], seed: number, count: number) {
  const random = randomSource(seed),
    poses: Pose[] = [];
  if (!gaps.length) return poses;
  for (let k = 0; k < count; k++) {
    const gap = gaps[Math.floor(random() ** 1.35 * gaps.length)];
    const m = pool[Math.floor(random() ** 2 * pool.length)];
    const ratio = Math.exp((random() * 2 - 1) * 1.6) * (random() < 0.5 ? -1 : 1);
    const hull = m.hull;
    let i = Math.floor(random() * hull.length);
    if (random() < 0.72) {
      for (let j = 0; j < 3; j++) {
        const alt = Math.floor(random() * hull.length);
        const length = (n: number) => Math.hypot((hull[n].x - hull[(n + 1) % hull.length].x) * ratio, hull[n].y - hull[(n + 1) % hull.length].y);
        if (length(alt) > length(i)) i = alt;
      }
    }
    const a = hull[i],
      b = hull[(i + 1) % hull.length];
    const theta = gap.angle - Math.atan2(b.y - a.y, (b.x - a.x) * ratio) + (ratio < 0 ? Math.PI : 0);
    const pivot = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const along = (random() - 0.5) * gap.span,
      inset = shape.extent * (0.00015 + 0.009 * random() ** 2);
    const pos = {
      x: gap.x + along * Math.cos(gap.angle) - inset * Math.sin(gap.angle),
      y: gap.y + along * Math.sin(gap.angle) + inset * Math.cos(gap.angle)
    };
    const sy = (shape.extent * (0.055 + 0.48 * random())) / Math.sqrt(m.area * Math.abs(ratio));
    const p = place(m, pos, sy * ratio, sy, theta, pivot);
    if (contained(p, shape)) poses.push(p);
  }
  return poses;
}

export type RimFit = { poses: Pose[]; seed: number };
export async function fitRim(p: Pose, fit: RimFit, index: number, score: (q: Pose) => number, tick: Checkpoint) {
  const c = toWorld(p, p.m.core),
    width = Math.sqrt(p.m.area * Math.abs(p.sx * p.sy));
  let best = p,
    value = score(p);
  const random = randomSource(fit.seed + index * 271);
  const n = fit.poses.length;
  for (let j = 0; j < Math.min(n, 1400); j++) {
    const q = fit.poses[n <= 1400 ? j : Math.floor(random() * n)],
      d = toWorld(q, q.m.core);
    if (index > 2 && Math.hypot(d.x - c.x, d.y - c.y) > width * 0.85) continue;
    const v = score(q);
    if (v > value + 0.001) {
      best = q;
      value = v;
    }
    if (!(j % 32)) {
      const pause = tick('optimize', 32);
      if (pause) await pause;
    }
  }
  return best;
}
