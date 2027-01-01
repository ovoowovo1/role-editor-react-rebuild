import { contained, footprint, place } from './compositor';
import { paint } from './layoutOptimizer';
import { buildTopBuffer, scoreSingleCandidate } from './patchFit';
import { BLACK, isSolidBlack, type Verified } from './qualityValidator';
import { cell } from './shapeAnalysis';
import type { Checkpoint, Material, Pose, Shape } from './types';

export interface BudgetEvent {
  strategy: 'edge' | 'micro' | 'shift' | 'pair';
  generated: number;
  screened: number;
  rejected: number;
  accepted: number;
}

function gaps(shape: Shape, mask: Uint8Array) {
  const { grid: g, polygon } = shape;
  const area = polygon.reduce((sum, a, i) => {
    const b = polygon[(i + 1) % polygon.length];
    return sum + a.x * b.y - a.y * b.x;
  }, 0);
  const edges = polygon
    .map((p, i) => {
      const q = polygon[(i + 1) % polygon.length];
      const [a, b] = area > 0 ? [p, q] : [q, p];
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      return { a, length, angle: Math.atan2(b.y - a.y, b.x - a.x), bins: new Map<number, number>() };
    })
    .filter(e => e.length > 0);
  const holes = [];
  for (let i = 0; i < mask.length; i++) {
    if (g.zone[i] !== 1 || mask[i] & BLACK) continue;
    const p = cell(g, i);
    if (holes.length < 4096) holes.push(p);
    let nearest = Infinity,
      edge = edges[0],
      offset = 0;
    for (const e of edges) {
      const dx = p.x - e.a.x,
        dy = p.y - e.a.y,
        c = Math.cos(e.angle),
        s = Math.sin(e.angle);
      const t = Math.min(e.length, Math.max(0, dx * c + dy * s));
      const d = (dx - t * c) ** 2 + (dy - t * s) ** 2;
      if (d < nearest) {
        nearest = d;
        edge = e;
        offset = t;
      }
    }
    if (nearest < 64 * g.step * g.step) {
      const bin = Math.floor(offset / (12 * g.step));
      edge.bins.set(bin, (edge.bins.get(bin) ?? 0) + 1);
    }
  }
  const anchors = edges
    .flatMap(({ a, angle, bins, length }) =>
      Array.from(bins, ([bin, count]) => {
        const t = Math.min(length, (bin + 0.5) * 12 * g.step);
        return {
          x: a.x + t * Math.cos(angle) - 0.001 * Math.sin(angle),
          y: a.y + t * Math.sin(angle) + 0.001 * Math.cos(angle),
          angle,
          count
        };
      })
    )
    .sort((a, b) => b.count - a.count);
  return { anchors: anchors.slice(0, 160), holes };
}

// Align the actual scaled hull chord, including the bilinear sampling margin.
function* edgePoses(anchors: ReturnType<typeof gaps>['anchors'], pool: Material[], step: number) {
  for (const m of pool)
    for (const ratio of [4.9, 1 / 4.9]) {
      const chords = m.hull
        .map((a, i) => {
          const b = m.hull[(i + 1) % m.hull.length];
          const dx = (b.x - a.x) * ratio,
            dy = b.y - a.y;
          return {
            length: Math.hypot(dx, dy),
            angle: Math.atan2(dy, dx),
            pivot: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
          };
        })
        .sort((a, b) => b.length - a.length)
        .slice(0, 4);
      for (const chord of chords)
        for (const at of anchors)
          for (const size of [0.12, 0.24, 0.48, 0.84, 1.25]) {
            const sy = (step * size) / Math.min(1, ratio);
            yield place(m, at, sy * ratio, sy, at.angle - chord.angle, chord.pivot);
          }
    }
}

function* microPoses(holes: ReturnType<typeof gaps>['holes'], pool: Material[], threshold: number, step: number) {
  for (const m of pool) {
    let i = m.rgba.findIndex((_, k, r) => k % 4 === 0 && isSolidBlack(r[k], r[k + 1], r[k + 2], r[k + 3], threshold)) / 4;
    if (i < 0) i = m.rgba.findIndex((_, k, r) => k % 4 === 0 && r[k + 3] >= 210) / 4;
    if (i < 0) continue;
    const pivot = { x: m.originX + (i % m.width) + 0.5, y: m.originY + Math.floor(i / m.width) + 0.5 };
    for (const at of holes)
      for (const scale of [0.001, step / 12, step / 4]) {
        yield place(m, at, scale, scale, 0, pivot);
      }
  }
}

export async function spendBudget(
  shape: Shape,
  pool: Material[],
  threshold: number,
  cap: number,
  target: number,
  tick: Checkpoint,
  current: () => { stack: Pose[]; verified: Verified },
  submit: (stack: Pose[]) => Promise<void>,
  report?: (event: BudgetEvent) => void
) {
  const g = shape.grid;
  const remaining = () => (current().verified.result.coveredRatio < target ? cap - current().stack.length : 0);
  let top = buildTopBuffer(current().stack, g);
  while (remaining() > 0) {
    const before = current();
    const { holes, anchors } = gaps(shape, before.verified.mask);
    // Keep complementary partial hits at the same sample from different materials.
    const partial = new Map<number, Map<Material, Pose>>();
    const samples = new Set(holes.slice(0, 256).map(p => Math.floor((p.x - g.x) / g.step) + g.width * Math.floor((p.y - g.y) / g.step)));
    for (const strategy of ['edge', 'micro', 'shift', 'pair'] as const) {
      if (!remaining()) break;
      const groups = Array.from(partial.values(), group => Array.from(group.values()));
      const stats: BudgetEvent = { strategy, generated: 0, screened: 0, rejected: 0, accepted: 0 };
      const attempt = async (stack: Pose[]) => {
        const prev = current();
        await submit(stack);
        if (prev === current()) {
          stats.rejected++;
          return false;
        }
        stats.accepted++;
        return true;
      };
      if (strategy === 'edge' || strategy === 'micro') {
        const candidates = [];
        const poses = strategy === 'edge' ? edgePoses(anchors, pool, g.step) : microPoses(holes, pool, threshold, g.step);
        for (const q of poses) {
          if (++stats.generated % 64 === 0) await tick('patch', 64);
          if (!contained(q, shape)) continue;
          const score = scoreSingleCandidate(q, true, top, shape, threshold);
          if (score > 0) candidates.push({ q, score });
          else if (score === 0) {
            footprint(q, g, (i, c) => {
              if (!samples.has(i) || c[3] < 32) return;
              const group = partial.get(i) ?? new Map<Material, Pose>();
              if (!group.has(q.m)) group.set(q.m, q);
              partial.set(i, group);
            });
          }
        }
        stats.screened = candidates.length;

        // Lazily re-rank overlapping patches after each accepted underlay.
        const queue = new Map<number, Pose[]>();
        const enqueue = (q: Pose, score: number) => {
          const bucket = queue.get(score) ?? [];
          bucket.push(q);
          queue.set(score, bucket);
        };
        for (const { q, score } of candidates) enqueue(q, score);
        let checked = 0;
        while (remaining() > 0 && queue.size) {
          if (++checked % 64 === 0) await tick('patch');
          const priority = Math.max(...queue.keys());
          const bucket = queue.get(priority)!;
          const q = bucket.pop()!;
          if (!bucket.length) queue.delete(priority);
          const gain = scoreSingleCandidate(q, true, top, shape, threshold);
          if (gain <= 0) continue;
          if (gain < priority) {
            enqueue(q, gain);
            continue;
          }
          if (await attempt([q, ...current().stack])) paint(top, q, g, true);
        }
      } else if (strategy === 'shift') {
        for (const [q] of groups.slice(0, 16)) {
          if (!current().stack.length) break;
          const stack = current().stack;
          const distance = (p: Pose) => Math.hypot(p.x - q.x, p.y - q.y);
          const p = stack.slice().sort((a, b) => distance(a) - distance(b))[0];
          for (const [dx, dy] of [
            [-1, 0],
            [1, 0],
            [0, -1],
            [0, 1]
          ]) {
            stats.generated++;
            const moved = {
              ...p,
              x: Math.round((p.x + (dx * g.step) / 2) * 1000) / 1000,
              y: Math.round((p.y + (dy * g.step) / 2) * 1000) / 1000
            };
            if (!contained(moved, shape)) continue;
            stats.screened++;
            if (await attempt([q, ...stack.map(v => (v === p ? moved : v))])) break;
          }
          if (stats.accepted) break;
        }
      } else if (remaining() >= 2) {
        const temp = top.slice();
        for (const [q, r] of groups) {
          if (!r) continue;
          if (++stats.generated % 4 === 0) await tick('patch', 4);
          temp.set(top);
          paint(temp, q, g, true);
          if (scoreSingleCandidate(r, true, temp, shape, threshold) <= 0) continue;
          stats.screened++;
          if (await attempt([r, q, ...current().stack])) break;
        }
      }
      report?.(stats);
      if (stats.accepted) break;
    }
    if (before === current()) break;
    top = buildTopBuffer(current().stack, g);
  }
}
