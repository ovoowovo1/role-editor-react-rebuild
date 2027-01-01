import { contained, place } from './compositor';
import { planes } from './thirdOptimize';
import type { Grid, Material, Pose, Shape } from './types';
import { cornersOf } from './whiteRegions';

// A stamp behind an opaque colour defect cannot hide it. Place a white
// tip near each cluster, directly above the neighbouring stroke, leaving
// the higher layers in place to mask the coloured body of the new stamp.
export function insertColourRepairs(stack: Pose[], shape: Shape, g: Grid, cells: Uint8Array, limit: number) {
  if (!stack.length || limit <= 0) return stack;
  const third = stack[0].m.part.code === 'third_deco_45';
  const pivot = third ? { x: -5.5, y: 0 } : { x: 0, y: 7.5 };
  const side = Math.max(1, Math.round(0.32 / g.step)),
    cols = Math.ceil(g.width / side);
  const groups = new Map<number, { x: number; y: number; n: number }>();
  for (let i = 0; i < cells.length; i++)
    if (cells[i] === 4) {
      const x = i % g.width,
        y = Math.floor(i / g.width);
      const k = Math.floor(x / side) + cols * Math.floor(y / side);
      const p = groups.get(k) ?? { x: 0, y: 0, n: 0 };
      p.x += x;
      p.y += y;
      p.n++;
      groups.set(k, p);
    }
  const tips = stack.map(p => ({
    x: p.x + p.cos * p.sx * pivot.x - p.sin * p.sy * pivot.y,
    y: p.y + p.sin * p.sx * pivot.x + p.cos * p.sy * pivot.y
  }));
  const extra = stack.map(() => [] as Pose[]);
  let count = 0;
  for (const group of [...groups.values()].sort((a, b) => b.n - a.n)) {
    const x = g.x + (group.x / group.n + 0.5) * g.step,
      y = g.y + (group.y / group.n + 0.5) * g.step;
    let index = 0,
      distance = Infinity;
    for (let i = 0; i < tips.length; i++) {
      const d = (tips[i].x - x) ** 2 + (tips[i].y - y) ** 2;
      if (d < distance) {
        index = i;
        distance = d;
      }
    }
    const p = stack[index];
    for (const scale of [0.85, 0.6, 0.4, 0.2]) {
      const q = place(p.m, { x, y }, Math.max(0.05, p.sx * scale), Math.max(0.05, p.sy * scale), (p.deg * Math.PI) / 180, pivot);
      if (!contained(q, shape)) continue;
      extra[index].push(q);
      count++;
      break;
    }
    if (count >= limit) break;
  }
  return stack.flatMap((p, i) => [p, ...extra[i]]);
}

// Rank by missed samples near the white lip. Spread additions over the
// outline and interior, then restore painter order before compositing.
export function gapCandidates(source: Pose[], grid: Grid, cells: Uint8Array, limit: number) {
  const { width: w, height: h, step, zone } = grid;
  const side = Math.max(1, Math.round(0.5 / step)),
    cols = Math.ceil(w / side);
  const demand = new Uint32Array(cols * Math.ceil(h / side));
  const bin = (x: number, y: number) => Math.floor(y / side) * cols + Math.floor(x / side);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const k = y * w + x;
      if (zone[k] === 1 && cells[k] !== 2) demand[bin(x, y)] += cells[k] === 4 ? 4 : 1;
    }
  const groups = new Map<number, number[]>();
  source.forEach((p, i) => {
    const third = p.m.part.code === 'third_deco_45';
    const x = (p.x - grid.x - (third ? 5.5 * p.sx * p.cos : 7.5 * p.sy * p.sin)) / step;
    const y = (p.y - grid.y + (third ? -5.5 * p.sx * p.sin : 7.5 * p.sy * p.cos)) / step;
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const id = bin(x, y);
    let bucket = groups.get(id);
    if (!bucket) {
      bucket = [];
      groups.set(id, bucket);
    }
    bucket.push(i);
  });
  const ranks: { i: number; score: number }[] = [];
  for (const [id, indices] of groups)
    indices.forEach((i, k) => {
      ranks.push({ i, score: (demand[id] + 1) / (1 + k) ** 2 });
    });
  return ranks
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .sort((a, b) => a.i - b.i)
    .map(r => source[r.i]);
}
export function thirdLayout(shape: Shape, m: Material, count: number, turn = 2.399963) {
  const { focus, radius } = shape,
    edges = planes(shape);
  const out: Pose[] = [];
  for (let j = 0; j < count; j++) {
    const a = j * turn,
      c = Math.cos(a),
      s = Math.sin(a);
    const limit = Math.min(...edges.map(([u, v, b]) => (b - focus.x * u - focus.y * v) / Math.max(0.00001, c * u + s * v)));
    const r = radius * 0.77 * (limit / (radius * 0.77)) ** (j / count);
    const x = focus.x + c * r,
      y = focus.y + s * r;
    let sx = r * 0.125,
      sy = r * 0.064;
    for (let i = 0; i < 36; i++) {
      const q = place(m, { x, y }, Math.max(0.05, sx), Math.max(0.05, sy), a + Math.PI + Math.atan((0.161 * sx) / sy), {
        x: -5.5,
        y: 0
      });
      if (contained(q, shape)) {
        out.push(q);
        break;
      }
      sx *= 0.87;
      sy *= 0.93;
      if (sx < 0.043 && sy < 0.045) break;
    }
  }
  const rim: Pose[] = [];
  for (let i = 0; i < edges.length; i++) {
    const [nx, ny, k] = edges[i];
    const vs = shape.polygon.filter(p => Math.abs(nx * p.x + ny * p.y - k) < 0.00001).sort((a, b) => ny * (a.x - b.x) - nx * (a.y - b.y));
    const a = vs[0],
      b = vs[vs.length - 1];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    for (const depth of [0.38, 0.25, 0.16, 0.09]) {
      for (let j = 0; j < Math.ceil(length / 0.6); j++) {
        const t = (j + 0.5) / Math.ceil(length / 0.6);
        const q = place(
          m,
          { x: a.x + (b.x - a.x) * t - depth * nx, y: a.y + (b.y - a.y) * t - depth * ny },
          0.05,
          0.062,
          Math.atan2(ny, nx) + Math.PI + Math.atan((0.161 * 0.05) / 0.062),
          { x: -5.5, y: 0 }
        );
        if (contained(q, shape)) rim.push(q);
      }
    }
  }
  const distance = (p: Pose) => Math.hypot(p.x - 5.5 * p.sx * p.cos - focus.x, p.y - 5.5 * p.sx * p.sin - focus.y);
  return rim
    .reverse()
    .slice(0, 2048 - out.length)
    .concat(out.sort((a, b) => distance(b) - distance(a)));
}

// Propagate distance through the inside of the mask, never through a notch.
// Bias the route toward the centre of each arm so a growing band has room.
export function concaveLayout(shape: Shape, m: Material, attempt = 0) {
  const { grid: g, distance } = shape,
    { width: w, height: h, step, zone } = g;
  const third = m.part.code === 'third_deco_45';
  const cost = new Float64Array(zone.length).fill(Infinity);
  const queue: number[] = [];
  const queued = new Uint8Array(zone.length);
  for (let i = 0; i < zone.length; i++)
    if (zone[i] === 2) {
      cost[i] = 0;
      queue.push(i);
      queued[i] = 1;
    }
  for (let k = 0; k < queue.length; k++) {
    const i = queue[k];
    queued[i] = 0;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const j = i + dy * w + dx;
        if (!zone[j] || !zone[i + dx] || !zone[i + dy * w] || (i % w) + dx < 0 || (i % w) + dx >= w) continue;
        const next = cost[i] + step * Math.hypot(dx, dy) * (1 + 0.6 / (1 + distance[j]));
        if (next >= cost[j]) continue;
        cost[j] = next;
        if (!queued[j]) {
          queue.push(j);
          queued[j] = 1;
        }
      }
  }
  const ids: number[] = [],
    prefix: number[] = [];
  let sum = 0;
  for (let i = 0; i < cost.length; i++)
    if (zone[i] === 1 && isFinite(cost[i])) {
      ids.push(i);
      sum += 1 + 14 / (1 + cost[i]) ** 1.65;
      prefix.push(sum);
    }
  if (!ids.length) return [];
  const out: { pose: Pose; depth: number }[] = [];
  const push = (x: number, y: number, a: number, depth: number, wide: number, long: number) => {
    for (let t = 0; t < 30; t++) {
      const u = Math.max(0.05, wide),
        v = Math.max(0.05, long);
      const pose = third
        ? place(m, { x, y }, v, u, a + Math.PI + Math.atan((0.161 * v) / u), { x: -5.5, y: 0 })
        : place(m, { x, y }, u, v, a - Math.PI / 2, { x: 0, y: 7.5 });
      if (contained(pose, shape)) {
        out.push({ pose, depth });
        return;
      }
      if (u === 0.05 && v === 0.05) break;
      wide *= 0.88;
      long *= 0.92;
    }
  };
  for (let j = 1; j <= 3600 && out.length < 1370; j++) {
    const value = ((j * 0.61803398875 + attempt * 0.3821) % 1) * sum;
    let lo = 0,
      hi = ids.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (prefix[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    const i = ids[lo],
      x = i % w,
      y = Math.floor(i / w);
    let u = 0,
      v = 0;
    for (let a = -3; a <= 3; a++)
      for (let b = -3; b <= 3; b++) {
        const z = cost[i + a + b * w];
        if (x + a >= 0 && x + a < w && y + b >= 0 && y + b < h && isFinite(z)) {
          u += a * (z - cost[i]);
          v += b * (z - cost[i]);
        }
      }
    const r = Math.min(cost[i] + shape.radius, Math.max(2, distance[i] * 2.3), 10);
    push(
      g.x + (x + 0.15 + 0.7 * ((j * 0.75487766) % 1)) * step,
      g.y + (y + 0.15 + 0.7 * ((j * 0.56984029) % 1)) * step,
      Math.atan2(v, u),
      cost[i],
      r * 0.09,
      r * 0.153
    );
  }
  out.sort((a, b) => b.depth - a.depth);
  const core = out.splice(0).map(o => o.pose);
  const polygon = cornersOf(shape);
  let perimeter = 0,
    area = 0;
  polygon.forEach((p, i) => {
    const q = polygon[(i + 1) % polygon.length];
    perimeter += Math.hypot(q.x - p.x, q.y - p.y);
    area += p.x * q.y - p.y * q.x;
  });
  for (const depth of third ? [0.076, 0.145, 0.23] : [0.101, 0.165, 0.245]) {
    polygon.forEach((p, i) => {
      const q = polygon[(i + 1) % polygon.length];
      const a = Math.atan2(q.y - p.y, q.x - p.x) - (Math.sign(area) * Math.PI) / 2;
      const n = Math.ceil((Math.hypot(q.x - p.x, q.y - p.y) * 225) / perimeter);
      for (let j = 0; j < n; j++) {
        const t = (j + 0.5) / n;
        push(p.x + (q.x - p.x) * t - depth * Math.cos(a), p.y + (q.y - p.y) * t - depth * Math.sin(a), a, depth, third ? 0.085 : 0.074, 0.05);
      }
    });
  }
  return out
    .slice(0, 2048 - core.length)
    .map(o => o.pose)
    .concat(core);
}
