import { detectLines } from '../src/lib/conversion/black-fill-v2/lineRepair';
import { noExtraArtifacts } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { describe } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { getCaseCtx, evaluateOne, decoToPose, roundDeco, parts } from './v7/editorBridge.mjs';
import { footprint, contained, layer, composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure, isSolidBlack, visibleFlags, isExposed } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { rimGaps, rimPoses } from '../src/lib/conversion/black-fill-v2/rimSearch';
const dir = 'reports/gap55/';
fs.mkdirSync(dir, { recursive: true });
for (const id of ['hat', 'ribbon', 'contrast']) {
  if (process.argv.includes('--recover') && !process.argv.includes(id)) continue;
  if (process.argv.includes('--contrast') && id !== 'contrast') continue;
  const c = await getCaseCtx(id),
    g = c.fine;
  const { decorations: d, eval: ref } = JSON.parse(fs.readFileSync('reports/v7/runs/v55-' + id + '-15m.json'));
  const base = evaluateOne(c, d);
  assert(base.legal);
  for (const k of ['coveredRatio', 'spillSamples', 'exposedSamples', 'visibleColorSamples', 'lineLength', 'leakSamples', 'layers'])
    assert.equal(base[k], ref[k], k);
  const stack = d.map(x => decoToPose(roundDeco(x), c)).reverse();
  const mask = new Uint8Array(g.zone.length),
    pixels = composite(stack, g);
  measure(pixels, g, 32, mask);
  for (let i = 0; i < mask.length; i++) if (g.zone[i] === 1) mask[i] |= visibleFlags(...pixels.subarray(i * 4, i * 4 + 4), 32, c.bg, i * 4);
  const extra = [];
  for (const part of parts)
    if (!c.matByCode.has(part.code)) {
      const m = describe(part, c.request, 0);
      assert(m?.area);
      extra.push([part.code, m.blackArea]);
      c.matByCode.set(part.code, m);
    }
  const mats = [...c.matByCode.values()],
    gaps = rimGaps(stack, c.shape, 32);
  const freq = new Uint32Array(mask.length),
    black = new Uint8Array(mask.length),
    rows = [],
    seen = new Set(),
    pool = [];
  const stats = { id, total: g.total, extra, stages: [], trials: {}, seconds: 0 };
  const start = Date.now();
  const point = i => ({ x: g.x + ((i % g.width) + 0.5) * g.step, y: g.y + (Math.floor(i / g.width) + 0.5) * g.step });
  const missing = [],
    counts = { black: 0, exposed: 0, intrinsic: 0, other: 0 };
  for (let i = 0; i < mask.length; i++)
    if (g.zone[i] === 1) {
      if (mask[i] & 1) counts.black++;
      else {
        missing.push(i);
        counts[isExposed(mask[i]) ? 'exposed' : mask[i] & 12 ? 'intrinsic' : 'other']++;
      }
    }
  stats.counts = counts;
  const pct = n => (100 * n) / g.total;
  function add(raw) {
    const d = roundDeco(raw),
      key = JSON.stringify(d);
    if (seen.has(key)) return;
    seen.add(key);
    const p = decoToPose(d, c);
    if (!contained(p, c.shape)) return;
    const hits = [],
      ink = [];
    let spill = false;
    footprint(p, g, (i, a) => {
      if (!g.zone[i] && Math.round(a[3]) >= 8) spill = true;
      if (g.zone[i] !== 1 || mask[i] & 1) return;
      hits.push(i);
      if (isSolidBlack(Math.round(a[0]), Math.round(a[1]), Math.round(a[2]), Math.round(a[3]), 32)) ink.push(i);
    });
    if (spill) return;
    for (const i of hits) freq[i]++;
    for (const i of ink) black[i] = 1;
    rows.push(Int32Array.from(hits));
    if (ink.length) pool.push({ d, ink: ink.length });
  }
  d.forEach(add);
  const covered = new Set();
  for (const n of [64, 256, 1024]) {
    for (const [j, m] of mats.entries()) {
      const proposals = rimPoses(c.shape, gaps, [m], 100000 + n * 200 + j, n);
      if (proposals.length) covered.add(m.part.code);
      for (const p of proposals) add(layer(p, 0));
    }
    // A covered point must lie in at least one footprint, even with alpha stacking.
    // Give common points free coverage and charge rare points to the 40 largest sets.
    const active = missing.filter(i => freq[i]);
    let bound = active.length;
    for (const limit of [1, 2, 4, 8, 16, 32, 64, 128, 256, Infinity]) {
      const sizes = rows.map(row => {
        let s = 0;
        for (const i of row) if (freq[i] <= limit) s++;
        return s;
      });
      sizes.sort((a, b) => b - a);
      bound = Math.min(bound, active.filter(i => freq[i] > limit).length + sizes.slice(0, 40).reduce((a, b) => a + b, 0));
    }
    stats.stages.push({
      attempts: n * mats.length,
      poses: rows.length,
      materials: covered.size,
      singleBlackGap: missing.filter(i => black[i]).length,
      unknown: missing.length - active.length,
      support: pct(counts.black + active.length),
      upper40: pct(counts.black + bound)
    });
  }
  console.log(id, extra, stats.stages.at(-1));
  if (process.argv.includes('--recover')) {
    const { recover } = await import('./recoverV9.mjs');
    await recover(c, stack, pool.sort((a, b) => b.ink - a.ink).slice(0, 50));
    continue;
  }
  if (process.argv.includes('--probe')) {
    const original = await c.validate(stack);
    const control = JSON.parse(fs.readFileSync(dir + id + '.json'));
    const check = async ds => {
      const st = ds.map(x => decoToPose(roundDeco(x), c)).reverse();
      const v = await c.validate(st);
      if (!v) return 'invalid';
      const a = v.result,
        b = original.result;
      const lines = detectLines(v.mask, g);
      if (
        !noExtraArtifacts(b, a) ||
        a.visibleColorSamples > b.visibleColorSamples ||
        lines.length > base.lineCount ||
        lines.reduce((n, l) => n + l.length, 0) > base.lineLength + 1e-6
      )
        return 'artifacts';
      return a.coveredRatio > b.coveredRatio ? 'gain' : 'flat';
    };
    const probe = { bottom41: {}, bottom40: {} };
    pool.sort((a, b) => b.ink - a.ink);
    for (const { d: q } of pool.slice(0, 50)) {
      for (const [k, list] of [
        ['bottom41', d],
        ['bottom40', d.filter((_, i) => i !== control.remove[0][0])]
      ]) {
        const r = await check([...list, q]);
        probe[k][r] = (probe[k][r] || 0) + 1;
      }
    }
    fs.writeFileSync(dir + id + '-probe.json', JSON.stringify(probe));
    console.log(id, probe);
    continue;
  }
  const summary = e => [e.coveredRatio * 100, e.exposedSamples, e.visibleColorSamples, e.lineLength, e.leakSamples, e.spillSamples];
  stats.base = summary(base);
  const gains = [];
  let best = base,
    bestD = d;
  function trial(type, ds) {
    const t = (stats.trials[type] ??= { tested: 0, betterCoverage: 0, bridgeGain: 0, accepted: 0, rejected: {} });
    const e = evaluateOne(c, ds, false, base);
    t.tested++;
    if (e.coveredRatio > base.coveredRatio) t.betterCoverage++;
    if (e.legal && e.coveredRatio > base.coveredRatio) t.bridgeGain++;
    const why = e.failureReason || (e.lineCount > base.lineCount ? 'line_count' : null);
    if (why) {
      t.rejected[why] = (t.rejected[why] || 0) + 1;
      return;
    }
    t.accepted++;
    if (e.coveredRatio > base.coveredRatio) gains.push({ type, e, ds });
  }
  for (let j = 0; j < 40; j++) {
    const a = d[j];
    for (const step of [-1, 1]) {
      for (const delta of [
        { x: a.x + step * g.step },
        { y: a.y + step * g.step },
        { rotation: a.rotation + step * 0.5 },
        { scaleX: a.scaleX * (1 + step * 0.01) },
        { scaleY: a.scaleY * (1 + step * 0.01) }
      ]) {
        const q = roundDeco({ ...a, ...delta });
        addLocal(q);
      }
    }
    function addLocal(q) {
      const ds = d.slice();
      ds[j] = q;
      trial('local', ds);
    }
    if (j) {
      const ds = d.slice();
      ds.splice(j - 1, 2, a, d[j - 1]);
      trial('swap', ds);
    }
  }
  const costs = d
    .map((_, j) => [
      j,
      evaluateOne(
        c,
        d.filter((_, i) => i !== j)
      ).coveredRatio
    ])
    .sort((a, b) => b[1] - a[1]);
  stats.remove = costs;
  pool.sort((a, b) => b.ink - a.ink);
  for (const q of pool.slice(0, 50)) {
    const rest = d.filter((_, i) => i !== costs[0][0]);
    for (const pos of [0, 20, 39]) {
      const ds = rest.slice();
      ds.splice(pos, 0, q.d);
      trial('insert' + pos, ds);
    }
  }
  const original = await c.validate(stack);
  stats.strictGains = {};
  for (const { type, e, ds } of gains) {
    const v = await c.validate(ds.map(x => decoToPose(roundDeco(x), c)).reverse());
    if (!v || !noExtraArtifacts(original.result, v.result)) continue;
    stats.strictGains[type] = (stats.strictGains[type] || 0) + 1;
    if (e.coveredRatio > best.coveredRatio) {
      best = e;
      bestD = ds;
    }
  }
  stats.best = summary(best);
  stats.seconds = (Date.now() - start) / 1000;
  const out = dir + id;
  fs.writeFileSync(out + '.json', JSON.stringify({ ...stats, bestD }, null, 2));
  const map = Uint8Array.from(mask, (v, i) => (g.zone[i] !== 1 ? (g.zone[i] === 2 ? 2 : 0) : v & 1 ? 1 : isExposed(v) ? 3 : v & 12 ? 4 : 5));
  const reach = Uint8Array.from(map, (v, i) => (v <= 2 ? v : black[i] ? 6 : freq[i] ? 7 : 8));
  fs.writeFileSync(out + '.bin', Buffer.concat([Buffer.from(map), Buffer.from(reach)]));
  fs.writeFileSync(out + '.size', [g.width, g.height].join(' '));
  console.log(id, counts, stats.best, stats.seconds);
}
