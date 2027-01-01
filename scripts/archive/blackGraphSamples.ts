/** Generate training groups from synthetic polygons, never benchmark layouts. */
import fs from 'node:fs';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { decodePngFile } from '../src/test/blackFillAudit';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { place } from '../src/lib/conversion/black-fill-v2/compositor';
import { flatten, stamp, pop, type Stamp } from '../src/lib/conversion/black-fill-v2/occlusionPlanner';
import { randomSource } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { features, link } from '../src/lib/conversion/black-fill-v2/occlusionGraph';
import type { Shape, FillRequest } from '../src/lib/conversion/black-fill-v2/types';
const dir = 'reports/black-fill-visuals/';
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const pool = await materials({ atlas, parts: filterPartOptionsByCamp('deco', 'skydow'), options: { blackThreshold: 32 } } as FillRequest, () => undefined);
const chains = JSON.parse(fs.readFileSync(dir + 'chains.json', 'utf8'));
const random = randomSource(7461);
const output = fs.openSync(dir + 'synthetic.ndjson', 'w');
let batch = '',
  count = 0;
for (let id = 0; id < 10000; id++) {
  const h = 6 + random() * 12,
    n = 6 + Math.floor(random() * 13);
  const polygon = Array.from({ length: n }, (_, i) => {
    const a = (i * 2 * Math.PI) / n,
      r = 0.58 + 0.42 * random();
    return { x: 18 * r * Math.cos(a), y: h * r * Math.sin(a) };
  });
  const radius = h * (0.22 + random() * 0.12);
  const dump = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1]
  ].map(([x, y]) => ({ x: x * radius, y: y * radius }));
  const grid = makeGrid(polygon, dump, 0.75),
    shape = { grid, extent: 36, focus: { x: 0, y: 0 } } as Shape;
  const edge = new Int32Array(Math.ceil(grid.zone.length / 32)),
    blank = edge.slice();
  grid.zone.forEach((z, i) => {
    if (z === 1 && [1, -1, grid.width, -grid.width].some(d => !grid.zone[i + d])) edge[i >>> 5] |= 1 << (i & 31);
  });
  const candidates: Stamp[] = [];
  const chain = chains[id % chains.length];
  const angle = random() * Math.PI * 2;
  for (let j = 0; j < 96; j++) {
    const m = pool[j % 4 === 0 ? 1 + Math.floor(random() * 4) : 0];
    const hand = j % 3 === 0;
    const length = radius * (0.8 + random() * 3.2);
    const step = hand ? length * chain.advance * (chain.ending ? 0.7 : 1) : radius * random() * 2.5;
    const a = hand ? angle + chain.direction : random() * Math.PI * 2;
    const t = hand ? angle + (chain.turn * Math.PI) / 180 : random() * Math.PI * 2;
    const scale = (length / Math.sqrt(m.area)) * (hand ? chain.scale : 1),
      ratio = Math.exp(random() * 1.4 - 0.7);
    const p = place(m, { x: step * Math.cos(a), y: step * Math.sin(a) }, scale * ratio, scale / ratio, t);
    if (
      !m.hull.every(q => {
        const x = Math.floor((p.x + p.cos * p.sx * q.x - p.sin * p.sy * q.y - grid.x) / grid.step);
        const y = Math.floor((p.y + p.sin * p.sx * q.x + p.cos * p.sy * q.y - grid.y) / grid.step);
        return x >= 0 && x < grid.width && grid.zone[x + y * grid.width];
      })
    )
      continue;
    const s = stamp(p, shape, 32);
    if (s.area >= 3) candidates.push(s);
  }
  const room = 3 + Math.floor(random() * 23);
  let mask = blank;
  const next = (cover: Int32Array) => {
    let top: Stamp | undefined,
      best = 0;
    for (const q of candidates) {
      const l = link(q, cover, edge);
      if (!l.debt && l.gain > best) {
        top = q;
        best = l.gain;
      }
    }
    return top;
  };
  if (id % 2) {
    const q = next(mask);
    if (q) mask = flatten(mask, q);
  }
  const rows = [];
  for (const s of candidates) {
    const l = link(s, mask, edge);
    if (l.gain < 2) continue;
    let after = flatten(mask, s);
    const valid = !l.debt;
    if (valid)
      for (let k = 1; k < Math.min(4, room); k++) {
        const q = next(after);
        if (!q) break;
        after = flatten(after, q);
      }
    const score = valid ? after.reduce((v, w, i) => v + pop(w & ~mask[i]), 0) / grid.total : 0;
    rows.push([features(s, l, room, grid.total), valid ? 1 : 0, score, l.debt]);
  }
  batch += JSON.stringify({ id, polygon, dump, room, rows }) + '\n';
  count += rows.length;
  if (id % 200 === 199) {
    fs.writeSync(output, batch);
    batch = '';
  }
}
fs.closeSync(output);
console.log('10000 synthetic polygons', count, 'candidate rows');
