/** node --import tsx scripts/black5.ts <shard> <count> [deadline-ms] */
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { decodePngFile } from '../src/test/blackFillAudit';
import { fillCases, outline } from '../src/test/blackFillFixtures';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { randomSource, transformed } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { composite, place, toWorld, contained, footprint } from '../src/lib/conversion/black-fill-v2/compositor';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { validator, measure, noExtraArtifacts } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';
import { neuralEditRank } from '../src/lib/conversion/black-fill-v2/editTrials';
import type { Pose, Shape, Grid } from '../src/lib/conversion/black-fill-v2/types';
const root = 'reports/black-fill-visuals/',
  dir = root + 'V5-data/';
fs.mkdirSync(dir, { recursive: true });
const read = (name: string) => JSON.parse(fs.readFileSync(root + 'V42/' + name + '.json', 'utf8'));
const old = neuralEditRank(read('edits-model')),
  human = read('human5');
const atlas = decodePngFile('public/assets/gaf/decorations.png'),
  parts = filterPartOptionsByCamp('deco', 'skydow');
const options = {
  preferredLayerCount: 25,
  maxLayerCount: 25,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99,
  passes: 1
};
const tick = () => undefined,
  request = { atlas, parts, options, draft: fillCases.hat };
const pool = await materials(request, tick);
const [name, limit, deadline] = process.argv.slice(2),
  formal = ['hat', 'egg', 'irregular'].includes(name);
const hold = name.startsWith('hold');
const seed = Number(name.match(/\d+/)?.[0] || 0),
  start = Date.now();
const pass = process.argv[5] || 'R';
const N = 128 * 128,
  buf = Buffer.alloc(N * 40 + 32 * 18 * 4);
function image(s: Pose[], g: Grid) {
  const mask = new Uint8Array(g.zone.length),
    px = composite(s, g),
    q = measure(px, g, 32, mask);
  return { mask, px, q };
}
function batch(stack: Pose[], shape: Shape, rng: () => number) {
  const g = makeGrid(shape.polygon, shape.dump, shape.extent / 122),
    a = image(stack, g);
  const overlap = new Uint8Array(g.zone.length);
  for (const p of stack) footprint(p, g, i => overlap[i]++);
  buf.fill(0);
  for (let i = 0; i < g.zone.length; i++) {
    const z = g.zone[i],
      j = (i % g.width) + 128 * Math.floor(i / g.width);
    buf[j] = z === 1 ? 255 : 0;
    buf[N + j] = z === 2 ? 255 : 0;
    buf[N * 2 + j] = (a.mask[i] & 1) * 255;
    buf[N * 3 + j] = z === 1 && !buf[N * 2 + j] ? 255 : 0;
    buf[N * 4 + j] = a.mask[i] & 4 ? 255 : 0;
    buf[N * 5 + j] = z === 1 ? 255 - a.px[i * 4 + 3] : 0;
    buf[N * 6 + j] = overlap[i] * 10;
    buf[N * 7 + j] = z ? 255 : 0;
  }
  // Manhattan distance to the outer boundary.
  for (let i = 129; i < N - 129; i++) buf[7 * N + i] = Math.min(buf[7 * N + i], 8 + Math.min(buf[7 * N + i - 1], buf[7 * N + i - 128]));
  for (let i = N - 130; i >= 129; i--) buf[7 * N + i] = Math.min(buf[7 * N + i], 8 + Math.min(buf[7 * N + i + 1], buf[7 * N + i + 128]));
  const rows = [];
  for (let k = 0; k < 32; k++) {
    const mode = k % 8,
      s = stack.slice(),
      i = Math.floor(rng() * (s.length - 1)),
      p = s[i],
      h = human[Math.floor(rng() * human.length)];
    const radius = seed >= 30 || formal ? [0.06, 0.16, 0.38, 1][k >> 3] : 1;
    const scale = 1 + radius * (rng() * 0.075 - 0.034),
      dx = (rng() - 0.5) * g.step * 2 * radius,
      dy = (rng() - 0.5) * g.step * 2 * radius,
      angle = (rng() - 0.5) * 0.12 * radius;
    if (mode === 0) s[i] = transformed(p, dx, dy, angle, scale);
    if (mode === 1) s[i] = place(pool[1 + Math.floor(rng() * 4)], toWorld(p, p.m.core), p.sx, p.sy, (p.deg * Math.PI) / 180);
    if (mode === 2) [s[i], s[i + 1]] = [s[i + 1], s[i]];
    if (mode >= 3 && mode <= 6) {
      const n = mode - 1,
        lo = Math.min(i, s.length - n);
      for (let j = lo; j < lo + n; j++) s[j] = transformed(s[j], dx, dy, angle, scale);
      if (mode === 6) s.splice(lo, 3, ...s.slice(lo, lo + 3).reverse());
    }
    if (mode === 7 && radius === 1) {
      const q = s[i + 1],
        d = h.direction + (q.deg * Math.PI) / 180;
      s[i + 1] = transformed(q, -dx, -dy, 0, 1.04);
      s[i] = transformed(p, Math.cos(d) * g.step * h.advance, Math.sin(d) * g.step * h.advance, angle, Math.min(1.05, h.scale));
    }
    if (mode === 7 && radius !== 1) {
      const dst = Math.floor(rng() * s.length),
        q = s[dst];
      s[i + 1] = transformed(s[i + 1], -dx, -dy, -angle, 1 + radius * 0.02);
      s[i] = transformed(q, dx, dy, angle, scale);
    }
    const b = image(s, g),
      geo = b.q.coveredRatio - a.q.coveredRatio;
    for (let j = 0; j < g.zone.length; j++) buf[(8 + k) * N + (j % g.width) + 128 * Math.floor(j / g.width)] = 128 + 120 * ((b.mask[j] & 1) - (a.mask[j] & 1));
    const f = [
      geo,
      b.q.leakRatio - a.q.leakRatio,
      b.q.spillSamples / g.total,
      b.q.coveredRatio,
      a.q.coveredRatio,
      mode % 3,
      i % 3,
      scale,
      Math.sqrt(Math.abs(p.sx / p.sy))
    ];
    rows.push({ s, f: [...f, p.x / shape.extent, p.y / shape.extent, p.sin, p.cos, i / s.length, mode / 7, old(f)] });
  }
  return rows;
}
function chain(r: () => number, kind: number) {
  const m = pool[0],
    count = 18 + Math.floor(r() * 8),
    stack: Pose[] = [],
    a = r() * 6.28;
  const radius = 0.16 + r() * 0.02,
    aspect = 0.36 + r() * 0.32,
    shift = 1.9 + r() * 1.1;
  for (let j = 0; j < count; j++) {
    const theta = a;
    const dist = (count - 1 - j) * radius * aspect * (4.8 + kind * 0.236);
    const bend = radius * (kind % 3) * Math.sin((Math.PI * j) / (count - 1));
    stack.push(place(m, { x: dist * Math.cos(a) - bend * Math.sin(a), y: dist * Math.sin(a) + bend * Math.cos(a) }, radius * aspect, radius, theta));
  }
  const pts = stack.flatMap(p => p.m.hull.map(x => toWorld(p, x)));
  const pad = 0.003 + r() * 0.012;
  // Circumscribed support lines keep the complete hull inside each polygon.
  const n = 96 + kind * 2,
    step = (2 * Math.PI) / n;
  const distances = Array.from({ length: n }, (_, i) => Math.max(...pts.map(p => p.x * Math.cos(i * step) + p.y * Math.sin(i * step))) + pad);
  const poly = distances.map((d, i) => {
    const t = i * step,
      v = (distances[(i + 1) % n] - d * Math.cos(step)) / Math.sin(step);
    return [d * Math.cos(t) - v * Math.sin(t), d * Math.sin(t) + v * Math.cos(t)];
  });
  const j = Math.floor(r() * n),
    b = poly[j],
    c = poly[(j + 1) % n],
    f = 1 + 0.003 * (kind + 1);
  poly.splice(j + 1, 0, [((b[0] + c[0]) * f) / 2, ((b[1] + c[1]) * f) / 2]);
  const u = radius * 11;
  const draft = {
    target: outline(poly),
    dump: outline(
      Array.from({ length: 32 }, (_, i) => [
        u * (aspect * 1.35 * Math.cos((i * Math.PI) / 16) * Math.cos(a) - Math.sin((i * Math.PI) / 16) * Math.sin(a)),
        u * (aspect * 1.35 * Math.cos((i * Math.PI) / 16) * Math.sin(a) + Math.sin((i * Math.PI) / 16) * Math.cos(a))
      ]),
      'd'
    ),
    activeZone: 'target' as const
  };
  return { draft, stack };
}

function synthetic(r: () => number, kind: number) {
  const m = pool[0],
    count = 12 + Math.floor(r() * 14),
    stack: Pose[] = [],
    a = r() * 6.28,
    aspect = 0.54 + r() * 0.66;
  const radius = 0.14 + r() * 0.054,
    shift = 0.03 + r() * 0.36;
  for (let j = 0; j < count; j++) {
    const theta = a + (2 * Math.PI * j) / count,
      d = shift * (j < count - 8 ? 1 : 0);
    const scale = radius * 0.82 ** Math.max(0, j - count + 9);
    stack.push(place(m, { x: d * Math.cos(theta), y: d * Math.sin(theta) }, scale * aspect, scale / aspect, a + Math.sin(j * 2) * 0.075 + (j % 2) * Math.PI));
  }
  const pts = stack.flatMap(p => p.m.hull.map(x => toWorld(p, x)));
  const pad = 0.005 + r() ** 3 * 0.17;
  // Circumscribed support lines keep the complete hull inside each polygon.
  const n = 24 + kind * 2,
    step = (2 * Math.PI) / n;
  const distances = Array.from({ length: n }, (_, i) => Math.max(...pts.map(p => p.x * Math.cos(i * step) + p.y * Math.sin(i * step))) + pad);
  const poly = distances.map((d, i) => {
    const t = i * step,
      v = (distances[(i + 1) % n] - d * Math.cos(step)) / Math.sin(step);
    return [d * Math.cos(t) - v * Math.sin(t), d * Math.sin(t) + v * Math.cos(t)];
  });
  const j = Math.floor(r() * n),
    b = poly[j],
    c = poly[(j + 1) % n],
    f = 1 + 0.02 * (kind + 1);
  poly.splice(j + 1, 0, [((b[0] + c[0]) * f) / 2, ((b[1] + c[1]) * f) / 2]);
  const u = 1.12 + r() * 0.23;
  const draft = {
    target: outline(poly),
    dump: outline(
      [
        [-u, -u],
        [u, -u],
        [u, u],
        [-u, u]
      ],
      'd'
    ),
    activeZone: 'target' as const
  };
  return { draft, stack };
}
// Apply a rigid transform, then vary each contour vertex independently.
// Scale and coordinate rounding are rechecked by the editor validator.
function augment(r: () => number, src: any) {
  const a = r() * Math.PI * 2,
    c = Math.cos(a),
    s = Math.sin(a),
    factor = 0.63 + 0.48 * r();
  const turn = (x: number, y: number, t = 1) => ({ x: factor * t * (c * x - s * y), y: factor * t * (s * x + c * y) });
  const draft = structuredClone(src.draft);
  for (const k of ['target', 'dump'])
    for (const p of draft[k].pins) {
      Object.assign(p, turn(p.x, p.y, 1 + r() * (k === 'dump' ? 0.18 : seed >= 30 ? 0.01 + (0.09 * (seed % 3)) / 2 : 0.022)));
    }
  const stack: Pose[] = src.result.decorations
    .map((p: any) =>
      place(pool.find(m => m.part.code === p.code)!, turn(p.x, p.y), factor * p.scaleX, factor * p.scaleY, a + (p.rotation * Math.PI) / 180, { x: 0, y: 0 })
    )
    .reverse();
  return { stack, draft };
}
function incremental(stack: Pose[], shape: Shape, g: Grid) {
  const before = composite(stack, g);
  const cache = stack.map(p => {
    const pts = p.m.hull.map(q => toWorld(p, q));
    return pts;
  });
  return (s: Pose[]) => {
    let x0 = g.width,
      y0 = g.height,
      x1 = 0,
      y1 = 0;
    for (let i = 0; i < s.length; i++)
      if (s[i] !== stack[i]) {
        const p = s[i];
        if (!contained(p, shape)) return null;
        for (const q of [...cache[i], ...p.m.hull.map(q => toWorld(p, q))]) {
          const x = (q.x - g.x) / g.step,
            y = (q.y - g.y) / g.step;
          x0 = Math.min(x0, Math.floor(x) - 3);
          x1 = Math.max(x1, Math.ceil(x) + 3);
          y0 = Math.min(y0, Math.floor(y) - 3);
          y1 = Math.max(y1, Math.ceil(y) + 3);
        }
      }
    x0 = Math.max(0, x0);
    x1 = Math.min(g.width, x1);
    y0 = Math.max(0, y0);
    y1 = Math.min(g.height, y1);
    const pixels = before.slice();
    const width = x1 - x0,
      height = y1 - y0;
    if (width <= 0 || height <= 0) return null;
    const crop = composite(s, { ...g, width, height, x: g.x + x0 * g.step, y: g.y + y0 * g.step });
    for (let j = 0; j < height; j++) pixels.set(crop.subarray(j * width * 4, (j + 1) * width * 4), ((j + y0) * g.width + x0) * 4);
    return measure(pixels, g, 32);
  };
}
const loop = name.startsWith('loop');
const model = loop ? JSON.parse(fs.readFileSync(dir + (process.env.BLACK_MODEL || 'cnn') + '-scores.json', 'utf8')) : {};
const parent = 'train' + seed;
const parents = loop ? JSON.parse(fs.readFileSync(dir + parent + '.json', 'utf8')) : [];
const stats = [0, 0, 0, 0],
  meta = [];
const split = hold ? 3 : name.startsWith('test') ? 2 : name.startsWith('val') ? 1 : 0;
const family = hold
  ? JSON.parse(fs.readFileSync(dir + 'seed' + (seed - 100) + '.json', 'utf8'))
  : seed >= 20
    ? JSON.parse(fs.readFileSync(dir + 'seed' + (split === 0 ? seed % 4 : split + 3) + '.json', 'utf8'))
    : null;
const resumePath = dir + name + '.json';
if (!formal && fs.existsSync(resumePath)) {
  for (const row of JSON.parse(fs.readFileSync(resumePath, 'utf8'))) {
    meta.push(row);
    stats[row.cov < 0.75 ? 0 : row.cov < 0.85 ? 1 : row.cov < 0.9 ? 2 : 3]++;
  }
}
let id = meta.length,
  lastSaved = start;
for (let attempt = id ? (loop ? id : meta[id - 1].token - 10000000 * split - seed * 100003 - 16) : 0; id < +limit && attempt < +limit * 60; attempt++) {
  if (Date.now() > Number(deadline)) break;
  if (loop && attempt >= parents.length) break;
  const token = loop ? parents[attempt].token : (formal && pass !== 'R' ? pass.charCodeAt(0) * 1000 : 0) + 10000000 * split + seed * 100003 + attempt + 17,
    r = randomSource(Math.imul(token, 2654435761) >>> 0);
  let { stack, draft } = family ? augment(r, family) : (seed >= 10 ? chain : synthetic)(r, split * 3 + ((token - 10000000 * split - seed * 100003 - 17) % 3));
  let underlay = [];
  if (formal) {
    const base = read(name + '-' + (process.argv[6] || 'v5fit'));
    stack = base.decorations
      .map((p: any) =>
        place(pool.find(m => m.part.code === p.code)!, p, p.scaleX, p.scaleY, (p.rotation * Math.PI) / 180, {
          x: 0,
          y: 0
        })
      )
      .reverse();
    draft = fillCases[name];
    if (name === 'hat') {
      const { parseRoleBytes } = await import('../src/lib/serialization/roleSerializationImport');
      underlay = parseRoleBytes(fs.readFileSync(root + 'V4.2/Skydow-hat-V4.2.twrole')).role.decorations.slice(25);
    }
  }
  const shape = analyzeShape(draft, 60);
  if (!shape) continue;
  if (!formal && image(stack, shape.grid).q.leakRatio > 0.007) continue;
  const validate = await validator(shape, { ...request, draft, underlay }, tick);
  let ref = await validate(stack);
  if (!ref) continue;
  if (!formal && (loop ? attempt : id) % 32 === 31) {
    const polished = await contourFit(stack, shape, 32, tick, async () => {}, 1, 15, token);
    const q = await validate(polished);
    if (q && noExtraArtifacts(ref.result, q.result) && q.result.coveredRatio > ref.result.coveredRatio) {
      stack = polished;
      ref = q;
    }
  }
  if (loop) {
    const row = batch(stack, shape, r),
      rank = model[parent + '-' + attempt];
    const ids = rank.map((_: number, i: number) => i).sort((x: number, y: number) => rank[y] - rank[x]);
    // Reserve 8 randomly spread choices in addition to 8 model choices.
    const choices = new Set<number>([...ids.slice(0, 8), ...Array.from({ length: 8 }, (_, j) => j * 4 + (attempt % 4))]);
    for (const i of choices) {
      const q = await validate(row[i].s);
      if (q && q.result.coveredRatio > ref.result.coveredRatio && noExtraArtifacts(ref.result, q.result)) {
        stack = row[i].s;
        ref = q;
      }
    }
  }
  const cov = ref.result.coveredRatio;
  if (!formal && (cov < 0.5 || cov > 0.95)) continue;
  const bin = cov < 0.75 ? 0 : cov < 0.85 ? 1 : cov < 0.9 ? 2 : 3;
  const rows = batch(stack, shape, r);
  const trials = [];
  const delta = incremental(stack, shape, ref.grid);
  for (const [k, { s, f }] of rows.entries()) {
    const v = formal || id % 100 === 0 ? await validate(s) : null;
    const m = delta(s);
    const ok = formal
      ? v && noExtraArtifacts(ref.result, v.result)
      : m && !m.spillSamples && m.leakSamples <= ref.result.leakSamples && m.largestLeakArea <= ref.result.largestLeakArea;
    const gain = ok ? (formal ? v!.result : m!).coveredRatio - cov : 0;
    if (!formal && id % 100 === 0 && Math.abs(gain - (v && noExtraArtifacts(ref.result, v.result) ? v.result.coveredRatio - cov : 0)) > 1 / ref.grid.total)
      throw Error('Mismatch');
    buf.set(new Uint8Array(new Float32Array([...f, gain, +!!ok]).buffer), N * 40 + k * 72);
    if (formal) trials.push(ok && gain > 0 ? v!.result : null);
  }
  const key = dir + (formal ? name + pass : name) + '-' + id;
  fs.writeFileSync(key + '.gz', gzipSync(buf, { level: 1 }));
  if (formal) fs.writeFileSync(key + '.json', JSON.stringify(trials));
  stats[bin]++;
  meta.push({ token, cov, count: stack.length, ms: Date.now() - start });
  if (++id % 100 === 0 || Date.now() - lastSaved > 550000) {
    lastSaved = Date.now();
    fs.writeFileSync(dir + (formal ? name + pass : name) + '.json', JSON.stringify(meta));
    console.log(name, id, stats, Date.now() - start);
  }
}
fs.writeFileSync(dir + (formal ? name + pass : name) + '.json', JSON.stringify(meta));
console.log(name, id, stats, Date.now() - start);
