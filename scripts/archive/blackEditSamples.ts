/** Generate local late-stage edits on synthetic silhouettes. No role fixtures. */
import fs from 'node:fs';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { decodePngFile } from '../src/test/blackFillAudit';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { randomSource, transformed } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { composite, place, toWorld } from '../src/lib/conversion/black-fill-v2/compositor';
import type { Grid, Pose, FillRequest } from '../src/lib/conversion/black-fill-v2/types';
const dir = 'reports/black-fill-visuals/V42/';
fs.mkdirSync(dir, { recursive: true });
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const pool = await materials({ atlas, parts: filterPartOptionsByCamp('deco', 'skydow'), options: { blackThreshold: 32 } } as FillRequest, () => undefined);
const rng = randomSource(122041),
  n = 96;
const g: Grid = { width: n, height: n, x: -4, y: -4, step: 1 / 12, total: 0, zone: new Uint8Array(n * n) };
const fd = fs.openSync(dir + 'edits42.ndjson', 'w');
function classify(data: Uint8Array, i: number) {
  const j = i * 4,
    hi = Math.max(data[j], data[j + 1], data[j + 2]),
    lo = Math.min(data[j], data[j + 1], data[j + 2]);
  if (data[j + 3] >= 245 && hi <= 32 && hi - lo <= 12) return 1;
  return data[j + 3] >= 100 && (hi > 48 || hi - lo > 18) ? -1 : 0;
}
let id = 0;
const seen = new Set<number>();
for (let iter = 0; id < 22000 && iter < 500000; iter++) {
  const angle = rng() * Math.PI * 2,
    aspect = 0.68 + rng() * 0.55,
    kind = iter % 4;
  const radius = 0.108 + 0.018 * rng(),
    p = pool[0],
    stack: Pose[] = [];
  for (let k = 0; k < 6; k++) {
    const a = angle + 0.09 * Math.sin(k + iter);
    const delta = k < 3 ? 0.55 : 0.03;
    const scale = radius * (k < 3 ? 1 : 0.695 ** (k - 2));
    const xy = { x: delta * Math.cos(angle + k * 2.1), y: delta * Math.sin(angle + k * 2.1) };
    stack.push(place(p, xy, scale * aspect, scale / aspect, a));
  }
  const base = composite(stack, g);
  let count = 0,
    total = 0,
    hash = 0;
  const shift = rng() * Math.PI * 2,
    tip = rng() * 4 + 3;
  for (let i = 0; i < n * n; i++) {
    const x = (i % n) - 48,
      y = Math.floor(i / n) - 48;
    const dx = Math.abs(x * Math.cos(shift) + y * Math.sin(shift)),
      dy = x * Math.sin(shift) - y * Math.cos(shift);
    // Extend a real arc with a rounded bulge, a point, or a pair of thin lobes.
    const extra =
      kind === 0
        ? dx * dx + (dy - 18) ** 2 < 70
        : kind === 1
          ? dx * 1.7 + Math.abs(dy - 16) < 12
          : kind === 2
            ? Math.abs(dx - tip) < 3 && dy > 9 && dy < 27
            : dx < 11 && dy > 12 && dy < 24 + 3 * Math.sin(dx * 0.25);
    const active = base[i * 4 + 3] >= 235 || extra;
    const pocket = x * x + y * y < 50;
    g.zone[i] = pocket ? 2 : active ? 1 : 0;
    hash = Math.imul(hash ^ g.zone[i], 16777619);
    if (g.zone[i] === 1) {
      total++;
      if (classify(base, i) === 1) count++;
    }
  }
  if (!total || count < 0.75 * total || count > 0.95 * total || seen.has(hash)) continue;
  seen.add(hash);
  const rows = [];
  for (let j = 0; j < 6; j++) {
    const pos = Math.floor(rng() * 3),
      old = stack[pos],
      trial = stack.slice();
    const mode = j % 3,
      scale = 0.91 + 0.2 * rng();
    if (mode === 0) trial[pos] = transformed(old, rng() * 0.4 - 0.2, rng() * 0.4 - 0.2, rng() * 0.3 - 0.15, scale);
    if (mode === 1) {
      const m = pool[1 + Math.floor(rng() * 5)];
      trial[pos] = place(m, toWorld(old, old.m.core), old.sx * scale, old.sy * scale, (old.deg * Math.PI) / 180);
    }
    if (mode === 2) {
      const other = (pos + 1) % 3;
      [trial[pos], trial[other]] = [trial[other], trial[pos]];
      trial[other] = transformed(old, 0, 0, 0.07, scale);
    }
    const after = composite(trial, g);
    let delta = 0,
      coarse = 0,
      leak = 0,
      spill = 0,
      area = 0,
      solid = 0;
    for (let i = 0; i < n * n; i++) {
      if (g.zone[i] === 2) continue;
      const coarseSample = i % 3 === 1 && Math.floor(i / n) % 3 === 1;
      if (!g.zone[i]) {
        if (coarseSample && after[4 * i + 3] >= 8) spill++;
        continue;
      }
      const b = classify(base, i),
        a = classify(after, i);
      const diff = Number(a === 1) - Number(b === 1);
      delta += diff;
      if (coarseSample) {
        coarse += diff;
        leak += Number(a < 0) - Number(b < 0);
        area++;
        solid += Number(a === 1);
      }
    }
    const f = [coarse / area, leak / area, spill / area, solid / area, count / total, mode, pos, scale, aspect];
    rows.push([f, delta / total]);
  }
  fs.writeSync(fd, JSON.stringify({ id, hash, kind, coverage: count / total, rows }) + '\n');
  if (++id % 2000 === 0) console.log(id, iter);
}
fs.closeSync(fd);
if (id !== 22000) throw Error('Insufficient training groups: ' + id);
