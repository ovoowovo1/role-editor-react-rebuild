import { contained, toWorld } from './compositor';
import { transformed } from './layoutGenerator';
import { flatten, pop, type Stamp, stamp } from './occlusionPlanner';
import type { Pose, Shape } from './types';

function nearestEdge(shape: Shape, p: Pose) {
  const c = toWorld(p, p.m.core);
  let nearest = shape.outline[0],
    distance = Infinity;
  for (const edge of shape.outline) {
    const d = (edge.point.x - c.x) ** 2 + (edge.point.y - c.y) ** 2;
    if (d < distance) {
      nearest = edge;
      distance = d;
    }
  }
  return nearest;
}

// Grow backwards in painter order. Every new lower stroke must have all
// of its colour covered by the already placed upper run or by the pocket.
export function strokeRuns(stack: Pose[], mask: Int32Array, shape: Shape, threshold: number, room: number) {
  const first = stack[0],
    c = toWorld(first, first.m.core);
  const next = stack[1],
    prev = next && toWorld(next, next.m.core);
  const edge = nearestEdge(shape, first);
  const directions = [edge.angle, edge.angle + Math.PI];
  if (prev && Math.hypot(prev.x - c.x, prev.y - c.y) > shape.grid.step) directions.unshift(Math.atan2(c.y - prev.y, c.x - prev.x));
  const runs: Stamp[][] = [];
  for (let angle of directions) {
    let p = first,
      covered = mask;
    const run: Stamp[] = [];
    for (let n = 1; n <= Math.min(8, room); n++) {
      const local = nearestEdge(shape, p);
      const sign = Math.cos(angle - local.angle) >= 0 ? 1 : -1;
      const delta = local.angle + (sign < 0 ? Math.PI : 0) - angle;
      const turn = Math.max(-0.35, Math.min(0.35, 0.5 * Math.sin(delta) + sign * local.bend * 0.35));
      angle += turn;
      const stride = Math.sqrt(Math.abs(p.sx * p.sy) * p.m.area) / (1 + Math.abs(turn));
      let selected: Stamp | undefined;
      for (const f of [1, 0.8, 0.6, 0.45, 0.32, 0.22, 0.15, 0.1, 0.065]) {
        const distance = stride * f;
        const trial = transformed(p, distance * Math.cos(angle), distance * Math.sin(angle), turn, 1);
        if (!contained(trial, shape)) continue;
        const s = stamp(trial, shape, threshold);
        let gain = 0;
        for (let i = 0; i < s.words.length; i++) {
          const open = ~covered[s.words[i]];
          if (s.tint[i] & open) {
            gain = 0;
            break;
          }
          gain += pop(s.solid[i] & open);
        }
        if (gain >= 2) {
          selected = s;
          break;
        }
      }
      if (!selected) break;
      p = selected.pose;
      covered = flatten(covered, selected);
      run.unshift(selected);
      if (n === 2 || n === 4 || n === 8) runs.push(run.slice());
    }
  }
  return runs;
}
