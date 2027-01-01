import { composite, contained, footprint, place } from './compositor';
import { randomSource } from './layoutGenerator';
import { isColorLeak, isSolidBlack, visibleFlags } from './qualityValidator';
import { rimGaps, rimPoses } from './rimSearch';
import type { Checkpoint, Material, Pose, Shape } from './types';

export type NeighborhoodEvent = { size: number; changed: number; middle: boolean; accepted: boolean; gain: number };
export function neighborhoodSize(stalls: number) {
  return [1, 2, 3, 5, 7, 10][Math.min(stalls, 5)];
}

// Only cross layers whose coarse footprints intersect the candidate.
// The final validator still checks the entire stack at editor precision.
export function insertionSlots(overlaps: boolean[], original: number) {
  const slots = new Set([original]);
  overlaps.forEach((hit, i) => {
    if (hit) {
      slots.add(i);
      slots.add(i + 1);
    }
  });
  return [...slots];
}

export async function rebuildNeighborhood(
  stack: Pose[],
  shape: Shape,
  pool: Material[],
  limit: number,
  tick: Checkpoint,
  seed: number,
  size: number,
  submit: (poses: Pose[], changed: number, middle: boolean) => Promise<boolean>
) {
  const g = shape.grid,
    random = randomSource(seed),
    n = Math.min(stack.length, size);
  if (!n || !pool.length) return;
  const pixels = composite(stack, g);
  const gaps = rimGaps(stack, shape, limit);
  const targets: number[] = [];
  for (let i = 0; i < g.zone.length; i++) {
    const k = i * 4;
    if (g.zone[i] === 1 && visibleFlags(pixels[k], pixels[k + 1], pixels[k + 2], pixels[k + 3], limit, shape.backdropRgba, k)) targets.push(i);
  }
  const hot = targets[Math.floor(random() * targets.length)];
  const gap = gaps[Math.floor(random() ** 2 * gaps.length)];
  if (hot === undefined && !gap) return;
  const at =
    hot !== undefined && (!gap || random() < 0.65) ? { x: g.x + ((hot % g.width) + 0.5) * g.step, y: g.y + (Math.floor(hot / g.width) + 0.5) * g.step } : gap;
  const cache = new Map<Pose, number[]>();
  function cells(p: Pose) {
    let ids = cache.get(p);
    if (!ids) {
      const list: number[] = [];
      footprint(p, g, i => list.push(i));
      ids = list;
      cache.set(p, ids);
    }
    return ids;
  }
  const nearby = stack
    .map((p, i) => {
      let distance = Infinity;
      for (const j of cells(p)) {
        const x = g.x + ((j % g.width) + 0.5) * g.step,
          y = g.y + (Math.floor(j / g.width) + 0.5) * g.step;
        distance = Math.min(distance, (x - at.x) ** 2 + (y - at.y) ** 2);
      }
      return { i, distance: distance + random() * g.step * g.step * 4 };
    })
    .sort((a, b) => a.distance - b.distance);
  const removed = nearby
    .slice(0, n)
    .map(v => v.i)
    .sort((a, b) => a - b);
  const base = stack.filter((_, i) => !removed.includes(i));
  const buf = new Uint8Array(pixels.length);
  function rank(poses: Pose[]) {
    composite(poses, g, buf.fill(0));
    let value = 0;
    for (let i = 0; i < g.zone.length; i++) {
      if (g.zone[i] !== 1) continue;
      const k = i * 4,
        r = buf[k],
        b = buf[k + 2],
        a = buf[k + 3],
        green = buf[k + 1];
      if (isSolidBlack(r, green, b, a, limit)) value++;
      if (isColorLeak(r, green, b, a, limit)) value -= 6;
      if (visibleFlags(r, green, b, a, limit, shape.backdropRgba, k)) value -= 2;
    }
    return value;
  }
  const fresh = rimPoses(shape, gaps, pool, seed, 160);
  type Node = { poses: Pose[]; score: number; middle: boolean };
  let beam: Node[] = [{ poses: base, score: 0, middle: false }];
  for (const index of removed) {
    const p = stack[index],
      choices = [p];
    for (let j = 0; j < 6; j++) {
      const d = g.step * (0.25 + random() * 2),
        angle = random() * Math.PI * 2;
      const q = place(
        p.m,
        { x: p.x + d * Math.cos(angle), y: p.y + d * Math.sin(angle) },
        p.sx * (0.98 + 0.04 * random()),
        p.sy * (0.98 + 0.04 * random()),
        ((p.deg + random() * 4 - 2) * Math.PI) / 180,
        { x: 0, y: 0 }
      );
      if (contained(q, shape)) choices.push(q);
    }
    if (fresh.length) choices.push(fresh[Math.floor(random() * fresh.length)]);
    const next: Node[] = [];
    for (const q of choices) {
      const hit = new Set(cells(q));
      for (const node of beam) {
        const overlap = node.poses.map(o => cells(o).some(i => hit.has(i)));
        const slots = insertionSlots(overlap, index);
        // Bound work even for a stack of coincident sprites.
        const selected = slots.length <= 6 ? slots : [index, ...Array.from({ length: 5 }, () => slots[Math.floor(random() * slots.length)])];
        for (const slot of new Set(selected)) {
          const pause = tick('patch', 1);
          if (pause) await pause;
          const poses = node.poses.slice();
          poses.splice(slot, 0, q);
          next.push({
            poses,
            score: rank(poses),
            middle: node.middle || (slot !== index && slot > 0 && slot < poses.length - 1)
          });
        }
      }
    }
    const scores = new Set<number>();
    beam = next
      .sort((a, b) => b.score - a.score)
      .filter(t => {
        if (scores.has(t.score)) return false;
        scores.add(t.score);
        return true;
      })
      .slice(0, 4);
  }
  for (const node of beam) {
    const changed = removed.filter(i => stack[i] !== node.poses[i]).length;
    if (changed && (await submit(node.poses, changed, node.middle))) return;
  }
}
