import { contained, footprint } from '../src/lib/conversion/black-fill-v2/compositor';
import type { Pose } from '../src/lib/conversion/black-fill-v2/types';
import { shape, g, n, key } from './black6Case';

type S = {
  p: Pose;
  w: Int32Array;
  black: Int32Array;
  solid: Int32Array;
  tint: Int32Array;
  support: Int32Array;
  area: number;
};
const stamps: S[] = [],
  seen = new Set<string>(),
  freq = new Uint32Array(g.zone.length),
  blackFreq = freq.slice();
const solid = new Int32Array(n),
  black = solid.slice(),
  tint = solid.slice(),
  support = solid.slice();
const w: number[] = [];
function encode(p: Pose): S {
  solid.fill(0);
  black.fill(0);
  tint.fill(0);
  support.fill(0);
  w.length = 0;
  let area = 0;
  footprint(p, g, (i, c) => {
    if (g.zone[i] !== 1) return;
    const j = i >>> 5,
      b = 1 << (i & 31);
    support[j] |= b;
    const hi = Math.max(c[0], c[1], c[2]),
      ch = hi - Math.min(c[0], c[1], c[2]);
    if (c[3] >= 244.5) {
      solid[j] |= b;
      if (hi <= 32.5 && ch <= 12.9) {
        black[j] |= b;
        area++;
      }
    }
    if (c[3] >= 48 && (hi > 36 || ch > 13)) tint[j] |= b;
  });
  for (let j = 0; j < n; j++) if (support[j]) w.push(j);
  const compress = (x: Int32Array) => Int32Array.from(w, k => x[k]);
  return {
    p,
    w: Int32Array.from(w),
    black: compress(black),
    solid: compress(solid),
    tint: compress(tint),
    support: compress(support),
    area
  };
}
function each(s: S, type: 'support' | 'black', visit: (i: number) => void) {
  for (let j = 0; j < s.w.length; j++) {
    let bits = s[type][j];
    while (bits) {
      const bit = bits & -bits;
      visit((s.w[j] << 5) + 31 - Math.clz32(bit));
      bits ^= bit;
    }
  }
}
function add(p: Pose, limit: number) {
  if (stamps.length >= limit || seen.has(key(p)) || !contained(p, shape)) return;
  const s = encode(p);
  if (!s.area) return;
  stamps.push(s);
  seen.add(key(p));
  each(s, 'support', i => freq[i]++);
  each(s, 'black', i => blackFreq[i]++);
}
// Lagrangian bound on the finite 25-set maximum coverage relaxation.
// For any 0<=u<=1, sum(1-u) + sum of the 25 largest weighted set sizes bounds any union.
function dual(type: 'support' | 'black') {
  const count = type === 'support' ? freq : blackFreq;
  const union = count.reduce((v, c) => v + Number(c > 0), 0);
  const u = Float64Array.from(count, c => (c > 0 ? Math.min(1, 80 / c) : 1));
  let best = union;
  const hits = new Uint8Array(u.length);
  for (let t = 0; t < 30; t++) {
    const top: { i: number; v: number }[] = [];
    for (let i = 0; i < stamps.length; i++) {
      const s = stamps[i];
      let v = 0;
      for (let j = 0; j < s.w.length; j++) {
        let bits = s[type][j];
        while (bits) {
          const bit = bits & -bits;
          v += u[(s.w[j] << 5) + 31 - Math.clz32(bit)];
          bits ^= bit;
        }
      }
      if (top.length < 25 || v > top[24].v) {
        let j = top.length;
        while (j && top[j - 1].v < v) {
          top[j] = top[j - 1];
          j--;
        }
        top[j] = { i, v };
        if (top.length > 25) top.length = 25;
      }
    }
    let value = top.reduce((a, b) => a + b.v, 0);
    hits.fill(0);
    for (const q of top) each(stamps[q.i], type, i => hits[i]++);
    const rate = 0.045 / (1 + t * 0.6);
    for (let i = 0; i < u.length; i++)
      if (count[i]) {
        value += 1 - u[i];
        u[i] = Math.max(0, Math.min(1, u[i] + rate * (1 - hits[i])));
      }
    best = Math.min(best, value);
  }
  return { union: union / g.total, upper: Math.floor(best + 1e-6) / g.total };
}
export { type S, stamps, seen, freq, blackFreq, encode, each, add, dual };
