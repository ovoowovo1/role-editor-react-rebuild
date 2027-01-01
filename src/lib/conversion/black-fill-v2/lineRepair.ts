import { contained, place, sample } from './compositor';
import type { Verified } from './qualityValidator';
import type { Checkpoint, Grid, Pose, Shape } from './types';

type Line = { cells: number[]; length: number };
export function detectLines(mask: Uint8Array, g: Grid) {
  const w = g.width,
    bits = new Uint8Array(mask.length),
    lines: Line[] = [];
  const directions = [-w, -w + 1, 1, w + 1, w, w - 1, -1, -w - 1];
  // The validation grid has an empty border. Also clip for cropped test grids.
  for (let i = w; i < mask.length - w; i++) if (i % w && i % w < w - 1 && g.zone[i] === 1 && mask[i] & 8) bits[i] = 1;
  for (let i = w; i < bits.length - w; i++) {
    if (bits[i] !== 1) continue;
    const cells = [i];
    bits[i] = 2;
    for (const j of cells)
      for (const d of directions)
        if (bits[j + d] === 1) {
          cells.push(j + d);
          bits[j + d] = 2;
        }
    if (cells.length * Math.SQRT2 * g.step < 0.5) continue;
    // Zhang–Suen thinning. Count each edge once, skipping diagonal shortcuts.
    let changed = true,
      spine = cells.slice();
    while (changed) {
      changed = false;
      for (const phase of [0, 1]) {
        const remove: number[] = [];
        for (const j of spine) {
          const n = directions.map(d => Number(bits[j + d] === 2));
          const count = n.reduce((a, b) => a + b, 0);
          if (count < 2 || count > 6 || n.filter((x, k) => x && !n[(k + 1) % 8]).length !== 1) continue;
          const [a, , b, , c, , d] = n;
          if (phase ? a * d * (b + c) : b * c * (a + d)) continue;
          remove.push(j);
        }
        if (remove.length) {
          changed = true;
          for (const j of remove) bits[j] = 0;
          spine = spine.filter(j => bits[j]);
        }
      }
    }
    let length = 0;
    for (const j of spine) {
      if (bits[j + 1]) length++;
      if (bits[j + w]) length++;
      else for (const d of [-1, 1]) if (!bits[j + d] && bits[j + w + d]) length += Math.SQRT2;
    }
    if (length * g.step >= 0.5 && length * length >= 2 * cells.length) lines.push({ cells, length: length * g.step });
  }
  return lines.sort((a, b) => b.length - a.length);
}

export class LineHistory {
  current: Line[] = [];
  private cleared = new Set<number>();
  private cache = new WeakMap<Verified, Line[]>();
  read(v: Verified) {
    let lines = this.cache.get(v);
    if (!lines) {
      lines = detectLines(v.mask, v.grid);
      this.cache.set(v, lines);
      v.result.lineCount = lines.length;
      v.result.lineLength = lines.reduce((sum, l) => sum + l.length, 0);
    }
    return lines;
  }
  allows(v: Verified) {
    return !this.read(v).some(l => l.cells.some(i => this.cleared.has(i)));
  }
  publish(v: Verified) {
    const next = this.read(v);
    const occupied = new Set(next.flatMap(l => l.cells));
    for (const l of this.current) for (const i of l.cells) if (!occupied.has(i)) this.cleared.add(i);
    this.current = next;
  }
}

export async function repairLines(lines: Line[], stack: Pose[], shape: Shape, tick: Checkpoint, submit: (trial: Pose[]) => Promise<boolean>) {
  const g = shape.grid,
    rgba = new Float64Array(4);
  for (const line of lines.slice(0, 4)) {
    const points = line.cells
      .filter((_, k) => k % Math.ceil(line.cells.length / 32) === 0)
      .map(i => ({
        x: g.x + ((i % g.width) + 0.5) * g.step,
        y: g.y + (Math.floor(i / g.width) + 0.5) * g.step
      }));
    function score(poses: Pose[], weights?: number[]) {
      let cost = 0;
      for (const q of points) {
        let remain = 1;
        for (let k = poses.length - 1; k >= 0 && remain > 0; k--) {
          const p = poses[k],
            dx = q.x - p.x,
            dy = q.y - p.y;
          sample(p.m, (dx * p.cos + dy * p.sin) / p.sx - p.m.originX - 0.5, (dy * p.cos - dx * p.sin) / p.sy - p.m.originY - 0.5, rgba);
          const alpha = rgba[3] / 255;
          if (!alpha) continue;
          if (weights) weights[k] += remain * alpha;
          cost += remain * alpha * Math.max(rgba[0], rgba[1], rgba[2]);
          remain *= 1 - alpha;
        }
        cost += remain * 255;
      }
      return cost;
    }
    const weights = stack.map(() => 0),
      base = score(stack, weights);
    const ids = stack
      .map((_, i) => i)
      .filter(i => weights[i] > 0)
      .sort((a, b) => weights[b] - weights[a])
      .slice(0, 5);
    const trials: { poses: Pose[]; cost: number }[] = [];
    for (let n = 1; n <= ids.length; n++)
      for (let k = 0; k < 16; k++) {
        const pause = tick('verify');
        if (pause) await pause;
        const poses = stack.slice(),
          angle = (k * Math.PI) / 4,
          step = g.step * (k < 8 ? 1 : 2);
        for (const i of ids.slice(0, n)) {
          const p = stack[i];
          poses[i] = place(
            p.m,
            { x: p.x + step * Math.cos(angle), y: p.y + step * Math.sin(angle) },
            p.sx * (k < 8 ? 1 : 1.005),
            p.sy,
            ((p.deg + (k < 8 ? 0 : k % 2 ? 0.5 : -0.5)) * Math.PI) / 180,
            { x: 0, y: 0 }
          );
        }
        const cost = score(poses);
        if (cost < base && ids.slice(0, n).every(i => contained(poses[i], shape))) trials.push({ poses, cost });
      }
    for (const t of trials.sort((a, b) => a.cost - b.cost).slice(0, 6)) if (await submit(t.poses)) return;
  }
}
