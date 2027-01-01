import { toWorld, contained } from '../src/lib/conversion/black-fill-v2/compositor';
import type { Pose } from '../src/lib/conversion/black-fill-v2/types';
import { transformed } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { pop } from '../src/lib/conversion/black-fill-v2/occlusionPlanner';
import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';
import { growStroke } from '../src/lib/conversion/black-fill-v2/beamSearch';
import { time, save, read, tick } from './black6Catalog';
import { id, mode, uid, shape, g, n, rng, pack, unpack, metric, expired } from './black6Case';
import { type S, stamps, encode, add } from './black6Masks';

const rec = read((mode === 'Z' ? id + '-BC' : uid) + '-poses100000');
const roots: Pose[][] = rec.roots.map((row: any[]) => row.map(unpack));
const history: any[] = [];
let examined = 0;
const avg = (p: Pose) => Math.sqrt(Math.abs(p.sx * p.sy) * p.m.area);
const rootScore = (s: Pose[]) => metric(s).coveredRatio - 0.014 * s.length;
const rootOrder = roots
  .filter(r => r.length > 1)
  .map(s => ({ s, value: rootScore(s) }))
  .sort((a, b) => b.value - a.value);
const edge = new Int32Array(n);
for (let i = 0; i < g.zone.length; i++)
  if (g.zone[i] === 1 && [1, -1, g.width, -g.width, 2, -2, 2 * g.width, -2 * g.width].some(d => !g.zone[i + d])) edge[i >>> 5] |= 1 << (i & 31);
type State = { stack: Pose[]; bits: Int32Array; score: number };
function apply(state: State, s: S, bias: number) {
  const bits = state.bits.slice();
  let gain = 0;
  for (let j = 0; j < s.w.length; j++) {
    const word = s.w[j],
      fresh = s.black[j] & ~bits[word];
    gain += pop(fresh) + bias * pop(fresh & edge[word]);
    bits[word] |= s.solid[j];
  }
  return { stack: [s.p, ...state.stack], bits, score: state.score + gain };
}
function base(list: Pose[], bias: number) {
  let state: State = { stack: [], bits: new Int32Array(n), score: 0 };
  for (let i = list.length - 1; i >= 0; i--) state = apply(state, encode(list[i]), bias);
  return state;
}
function open(s: S, mask: Int32Array) {
  for (let j = 0; j < s.w.length; j++) if (s.tint[j] & ~mask[s.w[j]]) return true;
  return false;
}
function gain(s: S, mask: Int32Array, bias: number) {
  let v = 0;
  for (let j = 0; j < s.w.length; j++) {
    const i = s.w[j],
      bits = s.black[j] & ~mask[i];
    v += pop(bits) + bias * pop(bits & edge[i]);
  }
  return v;
}
// Start with the closing layers on top. Only add below an opaque union.
// Each chromatic core may be sealed by multiple already selected strokes.
function plan(seed: Pose[], width: number, bias: number, dict: S[], extra = 0) {
  let beam = [base(seed, bias)];
  const angle = rng() * 6.28;
  while (beam[0].stack.length < 25 && !expired()) {
    const branches: State[] = [];
    for (const st of beam) {
      const sectors: (S | undefined)[] = Array(12),
        scores = new Float64Array(12);
      function offer(s: S) {
        if (open(s, st.bits)) return;
        const v = gain(s, st.bits, bias);
        if (!v) return;
        const center = toWorld(s.p, s.p.m.core);
        const sector = Math.floor((12 * (Math.atan2(center.y - shape.focus.y, center.x - shape.focus.x) + angle + 10 * Math.PI)) / (2 * Math.PI)) % 12;
        const score = v * (1 + extra * rng());
        if (score > scores[sector]) {
          scores[sector] = score;
          sectors[sector] = s;
        }
      }
      for (let i = 0; i < dict.length; i++) offer(dict[i]);
      examined += dict.length;
      // Construct bridges backwards when fixed candidates do not connect.
      for (const p of st.stack.slice(0, 3)) {
        const stride = avg(p);
        for (let i = 0; i < 85; i++) {
          const a = rng() * Math.PI * 2,
            d = stride * rng() * 0.32;
          const q = transformed(p, Math.cos(a) * d, Math.sin(a) * d, (rng() - 0.5) * 0.46, 0.9 + rng() * 0.51);
          if (contained(q, shape)) offer(encode(q));
        }
      }
      const choices = sectors.flatMap((v, i) => (v ? [{ v, score: scores[i] }] : [])).sort((a, b) => b.score - a.score);
      for (const { v } of choices.slice(0, width === 1 ? 1 : 3)) {
        const grown = encode(growStroke(v.p, st.bits, { ...shape, grid: g }, 32).pose);
        const candidate = !open(grown, st.bits) && gain(grown, st.bits, bias) > gain(v, st.bits, bias) ? grown : v;
        branches.push(apply(st, candidate, bias));
      }
    }
    if (!branches.length) break;
    const keys = new Set<number>();
    beam = [];
    for (const st of branches.sort((a, b) => b.score - a.score)) {
      let hash = 0;
      for (let j = 0; j < n; j++) hash = Math.imul(hash ^ st.bits[j], 16777619);
      if (keys.has(hash)) continue;
      keys.add(hash);
      beam.push(st);
      if (beam.length >= width) break;
    }
  }
  return beam;
}
const archive: { s: Pose[]; q: number; raw: number; leak: number; source: string }[] = [];
function keep(states: State[], source: string) {
  for (const { stack: s } of states) {
    if (s.length !== 25) continue;
    const m = metric(s);
    const q = m.coveredRatio - 3 * m.leakRatio;
    archive.push({ s, q, raw: m.coveredRatio, leak: m.leakSamples, source });
  }
  archive.sort((a, b) => b.q - a.q);
}
function payload() {
  return archive.map(({ s, ...v }) => ({ ...v, poses: s.map(pack) }));
}
async function elastic(seed: Pose[], width: number, bias: number, dict: S[], extra = 0) {
  let beam = [base(seed, bias)];
  const angle = rng() * 6.28;
  while (beam[0].stack.length < 25 && !expired()) {
    const branches: State[] = [];
    for (const st of beam) {
      const sectors: (S | undefined)[] = Array(12),
        scores = new Float64Array(12);
      function offer(s: S) {
        if (open(s, st.bits)) return;
        const v = gain(s, st.bits, bias);
        if (!v) return;
        const center = toWorld(s.p, s.p.m.core);
        const sector = Math.floor((12 * (Math.atan2(center.y - shape.focus.y, center.x - shape.focus.x) + angle + 10 * Math.PI)) / (2 * Math.PI)) % 12;
        const score = v * (1 + extra * rng());
        if (score > scores[sector]) {
          scores[sector] = score;
          sectors[sector] = s;
        }
      }
      for (let i = 0; i < dict.length; i++) offer(dict[i]);
      examined += dict.length;
      // Construct bridges backwards when fixed candidates do not connect.
      for (const p of st.stack.slice(0, 3)) {
        const stride = avg(p);
        for (let i = 0; i < 190; i++) {
          const a = rng() * Math.PI * 2,
            d = stride * rng() * 0.32;
          const q = transformed(p, Math.cos(a) * d, Math.sin(a) * d, (rng() - 0.5) * 0.46, 0.9 + rng() * 0.51);
          if (contained(q, shape)) offer(encode(q));
        }
      }
      const choices = sectors.flatMap((v, i) => (v ? [{ v, score: scores[i] }] : [])).sort((a, b) => b.score - a.score);
      for (const { v } of choices.slice(0, width === 1 ? 1 : 3)) {
        const grown = encode(growStroke(v.p, st.bits, { ...shape, grid: g }, 32).pose);
        const candidate = !open(grown, st.bits) && gain(grown, st.bits, bias) > gain(v, st.bits, bias) ? grown : v;
        branches.push(apply(st, candidate, bias));
      }
    }
    if (!branches.length) break;
    const keys = new Set<number>();
    beam = [];
    for (const st of branches.sort((a, b) => b.score - a.score)) {
      let hash = 0;
      for (let j = 0; j < n; j++) hash = Math.imul(hash ^ st.bits[j], 16777619);
      if (keys.has(hash)) continue;
      keys.add(hash);
      beam.push(st);
      if (beam.length >= width) break;
    }
    if (beam[0].stack.length % 6 === 0) {
      for (let j = 0; j < Math.min(beam.length, 2); j++) {
        const current = beam[j];
        const a = await contourFit(current.stack, shape, 32, tick, async () => {}, 1, 58, Math.floor(rng() * 200000));
        const b = base(a, bias);
        if (b.score > current.score && metric(a).leakSamples <= metric(current.stack).leakSamples + 1) beam[j] = b;
      }
    }
  }
  return beam;
}

if (mode === 'Z') {
  const test = read(id + '-BC-poses100000');
  for (const p of test.candidates) add(unpack(p), 100000);
  const small = roots.filter(r => r.length === 1);
  const dict = stamps.filter(s => s.area >= 3);
  for (let k = 0; k < 12 && !expired(); k++) {
    const k0 = k % small.length;
    const root = small[k0];
    const state = await elastic(root, 3, (k % 4) * 0.32, dict, 0.03 * (k % 3));
    keep(state, 'joint-' + k);
    save(uid + '-search', { history, archive: payload(), elapsed: time(), examined });
    console.log(uid, k, archive[0]?.raw, archive[0]?.leak, time());
  }
} else {
  for (const target of [20000, 50000, 100000]) {
    for (let i = stamps.length; i < target; i++) add(unpack(rec.candidates[i]), target);
    const dict = stamps.filter(s => s.area > 2);
    const first = archive.length;
    for (let k = 0; k < 5 && !expired(); k++) {
      const root = k === 4 ? roots.find(s => s.length === 1)! : rootOrder[(k * 5 + target / 10000) % rootOrder.length].s;
      keep(plan(root, k < 2 ? 1 : 4, [0, 0.6, 1, 0.35, 0.25][k], dict, k === 3 ? 0.12 : 0), target + '-branch' + k);
    }
    const summary = {
      target,
      elapsed: time(),
      examined,
      layouts: archive.length - first,
      top: archive[0]?.raw,
      leak: archive[0]?.leak
    };
    console.log(uid, summary);
    history.push(summary);
    save(uid + '-search', { history, archive: payload() });
    if (expired()) break;
  }
  // Rebuild patches of different cardinality. Unsealed dependants are removed
  // with their support, then a fresh acyclic order is selected.
  const shortlist = stamps.filter(s => s.area >= 4);
  for (let k = 0; k < 12 && !expired() && archive.length; k++) {
    const original = archive[k % Math.min(4, archive.length)].s;
    const cut = [3, 5, 8, 10, 12, 12][k % 6],
      idx = Math.floor(rng() * (25 - cut + 1));
    const tail = original.slice(idx + cut);
    const root = k % 6 === 5 ? rootOrder[Math.floor(rng() * rootOrder.length)].s : tail;
    let state = base(root, 0.4);
    for (const p of original.slice(0, idx).reverse()) {
      const a = encode(p);
      if (!open(a, state.bits)) state = apply(state, a, 0.4);
    }
    keep(plan(state.stack, 3, rng(), shortlist, 0.14), 'rebuild-' + cut + '-' + k);
    save(uid + '-search', { history, archive: payload(), elapsed: time(), examined });
  }
  console.log(uid, time(), archive.length, archive[0]?.raw);
}
