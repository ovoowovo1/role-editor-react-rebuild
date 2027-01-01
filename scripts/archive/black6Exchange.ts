import fs from 'node:fs';
import { toWorld } from '../src/lib/conversion/black-fill-v2/compositor';
import type { Pose } from '../src/lib/conversion/black-fill-v2/types';
import { pop } from '../src/lib/conversion/black-fill-v2/occlusionPlanner';
import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';
import { backdrop } from '../src/lib/conversion/black-fill-v2/backdrop';
import { out, read, tick } from './black6Catalog';
import { id, shape, req, g, n, rng, unpack, metric, expired } from './black6Case';
import { type S, stamps, encode, add } from './black6Masks';
import { middle, fine, tag, setTag, inspect, type Item, score, select, record } from './black6Quality';

// Joint replacement with the uncovered chromatic demand of retained lower layers.
// Sweep from top to bottom; a new pose pays existing debt only above its owner.
type Path = { upper: Int32Array; covered: Int32Array; selected: S[]; value: number };
const rec = read(id + '-BC-poses100000');
for (const p of rec.candidates) add(unpack(p), 100000);
const edge = new Int32Array(n),
  contrast = new Int32Array(n);
const bg = await backdrop(req, g, tick);
for (let i = 0; i < g.zone.length; i++)
  if (g.zone[i] === 1) {
    if ([2, -2, g.width * 2, -g.width * 2].some(d => !g.zone[i + d])) edge[i >>> 5] |= 1 << (i & 31);
    if (bg && bg[i] > 0.1) contrast[i >>> 5] |= 1 << (i & 31);
  }
function merge(bits: Int32Array, s: S) {
  for (let i = 0; i < s.w.length; i++) bits[s.w[i]] |= s.solid[i];
}
function exchange(s: Pose[], size: number, round: number) {
  const old = s.map(encode);
  const loss = s
    .map((p, i) => {
      const others = metric(s.filter((_, j) => i !== j));
      return { i, loss: others.coveredRatio - 1.8 * others.leakRatio, pt: toWorld(p, p.m.core) };
    })
    .sort((a, b) => b.loss - a.loss);
  const seed = loss[Math.floor(rng() ** 2 * 12)];
  const dist = (i: number) => Math.hypot(loss[i].pt.x - seed.pt.x, loss[i].pt.y - seed.pt.y);
  const slots = loss
    .map((v, j) => ({ i: v.i, cost: round % 3 === 0 ? j : round % 3 === 1 ? dist(j) : Math.abs(v.i - seed.i) }))
    .sort((a, b) => a.cost - b.cost)
    .slice(0, size)
    .map(v => v.i);
  const fixed = new Int32Array(n);
  for (let i = 0; i < 25; i++) if (!slots.includes(i)) merge(fixed, old[i]);
  let paths: Path[] = [{ upper: new Int32Array(n), covered: fixed, selected: [], value: 0 }];
  const weight = 0.15 + 1.3 * rng(),
    strength = 1 + 6 * rng();
  const dict = stamps.concat(old);
  for (let k = 24; k >= 0; k--) {
    if (!slots.includes(k)) {
      for (const a of paths) {
        merge(a.upper, old[k]);
        a.selected.push(old[k]);
      }
      continue;
    }
    const debt = new Int32Array(n),
      below = new Int32Array(n);
    for (let j = k - 1; j >= 0; j--)
      if (!slots.includes(j)) {
        const p = old[j];
        for (let t = 0; t < p.w.length; t++) debt[p.w[t]] |= p.tint[t] & ~below[p.w[t]];
        merge(below, p);
      }
    const next: Path[] = [];
    for (const a of paths) {
      const best: { s: S; v: number }[] = [];
      for (const p of dict) {
        let value = 0,
          unpaid = 0;
        for (let t = 0; t < p.w.length; t++) {
          const z = p.w[t],
            owed = p.tint[t] & ~a.upper[z];
          if (owed) {
            unpaid += pop(owed);
            if (unpaid > 1) break;
          }
          const fresh = p.black[t] & ~a.covered[z];
          value += pop(fresh) + weight * pop(fresh & edge[z]) + strength * pop(fresh & contrast[z]) + 24 * pop(p.solid[t] & debt[z] & ~a.upper[z]);
        }
        if (unpaid > 1 && p !== old[k]) continue;
        value -= 20 * unpaid;
        if (p === old[k] && unpaid <= 1) value *= round % 2 ? 0.91 : 0.72;
        if ((value <= 0 && p !== old[k]) || (best.length >= 3 && value <= best[2].v)) continue;
        if (a.selected.includes(p)) continue;
        best.push({ s: p, v: value });
        best.sort((a, b) => b.v - a.v);
        best.length = Math.min(3, best.length);
      }
      for (const { s: p, v } of best) {
        const upper = a.upper.slice(),
          covered = a.covered.slice();
        merge(upper, p);
        merge(covered, p);
        next.push({ upper, covered, value: a.value + v, selected: a.selected.concat(p) });
      }
    }
    paths = next.sort((a, b) => b.value - a.value).slice(0, 3);
  }
  return paths.map(q => q.selected.reverse().map(p => p.p));
}
const list: Item[] = [];
for (const variant of ['BC', 'B']) {
  for (const suffix of ['polished', 'coarse', 'partial', 'raw']) {
    const fname = id + '-' + variant + '-' + suffix;
    if (!fs.existsSync(out + fname + '.json')) continue;
    for (const v of read(fname).slice(0, 8)) list.push(score(v.poses.map(unpack), variant + '-' + v.source));
  }
}
const leaders = select(list, 10);
for (let i = 0; i < 36 && !expired(); i++) {
  const cut = [3, 5, 8, 10, 12][i % 5];
  const parent = leaders[Math.floor(rng() ** 2 * Math.min(leaders.length, 7))];
  const variants = exchange(parent.s, cut, i);
  if (!variants.length) continue;
  const draft = select(
    variants.map(s => score(s, parent.source)),
    1
  )[0];
  setTag('exchange-' + i + '-' + cut);
  const picked = await contourFit(draft.s, shape, 32, tick, inspect, 2, 18, 395 + i * 151);
  const s = await contourFit(picked, middle, 32, tick, inspect, 1, 34, 38831 + i * 99);
  const item = score(s, tag);
  leaders.push(item);
  leaders.sort((a, b) => b.score - a.score);
  if (i % 4 === 3) record(leaders, 'exchange');
  if (i % 3 === 2 || item.score >= leaders[1].score) {
    const optimized = await contourFit(s, fine, 32, tick, inspect, 1, 120, 245 + i);
    leaders.push(score(optimized, tag));
    leaders.sort((a, b) => b.score - a.score);
  }
}
record(leaders, 'final');
