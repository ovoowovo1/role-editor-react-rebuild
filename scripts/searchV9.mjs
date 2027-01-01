import { decoToPose, roundDeco } from './v7/editorBridge.mjs';
import { makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { contained, layer, footprint } from '../src/lib/conversion/black-fill-v2/compositor';
import { visibleFlags, isSolidBlack } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { backdropPixels } from '../src/lib/conversion/black-fill-v2/backdrop';
import { rimGaps, rimPoses } from '../src/lib/conversion/black-fill-v2/rimSearch';

// Cache the editor's bilinear samples. Only the beam uses the smaller grid.
async function scorer(c) {
  const g = makeGrid(c.shape.polygon, c.shape.dump, c.fine.step * 4);
  const bg = await backdropPixels(c.request, g, () => {});
  const cache = new WeakMap(),
    pixels = new Uint8Array(g.zone.length * 4);
  function taps(p) {
    if (!cache.has(p)) {
      const a = [];
      footprint(p, g, (i, t) => {
        if (g.zone[i] === 1) a.push(i, ...t);
      });
      cache.set(p, Float64Array.from(a));
    }
    return cache.get(p);
  }
  function score(s, detail = false) {
    pixels.fill(0);
    for (const p of s) {
      const a = taps(p);
      for (let k = 0; k < a.length; k += 5) {
        const i = a[k] * 4,
          alpha = a[k + 4] / 255,
          behind = (pixels[i + 3] * (1 - alpha)) / 255,
          sum = alpha + behind;
        for (let j = 0; j < 3; j++) pixels[i + j] = Math.round((a[k + 1 + j] * alpha + pixels[i + j] * behind) / sum);
        pixels[i + 3] = Math.round(sum * 255);
      }
    }
    const flags = detail ? new Int8Array(g.zone.length) : null;
    let value = 0;
    for (let i = 0; i < g.zone.length; i++)
      if (g.zone[i] === 1) {
        const k = i * 4,
          r = pixels[k],
          b = pixels[k + 2],
          green = pixels[k + 1],
          alpha = pixels[k + 3];
        const f = visibleFlags(r, green, b, alpha, 32, bg, k);
        const v = (isSolidBlack(r, green, b, alpha, 32) ? 1 : 0) - (f & 8 ? 5 : 0) - (f & 2 ? 3 : 0);
        if (detail) flags[i] = v;
        value += v;
      }
    return { value, flags, s };
  }
  return { score, taps };
}

export async function search({ c, stop, accept, stats, current }) {
  const { score, taps } = await scorer(c);
  const mats = [...c.matByCode.values()];
  let state = 4903;
  const rand = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 4294967296;
  const pick = a => a[Math.floor(rand() * a.length)];
  const shift = (p, x, y, r, u, v) =>
    decoToPose(roundDeco({ ...layer(p, 0), x: p.x + x, y: p.y + y, rotation: p.deg + r, scaleX: p.sx * u, scaleY: p.sy * v }), c);
  const counts = (stats.stages = {});
  const seen = new Set();
  async function submit(s, type) {
    if (stop() || s.length !== 40) return false;
    const k = s.map(p => [p.m.part.code, p.x, p.y, p.deg, p.sx, p.sy].join(',')).join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    const t = (counts[type] ??= { tested: 0, accepted: 0 });
    t.tested++;
    if (!accept(await c.validate(s), type)) return false;
    t.accepted++;
    return true;
  }
  function rank(s) {
    stats.screened++;
    return score(s);
  }
  // Beam search over alternative poses and local layer orders. Unfinished branches
  // may lose coverage or reveal colour, and never reach the published archive.
  async function repair(root, reference, depth, type) {
    const after = score(root, true).flags;
    const relevance = root
      .map((p, i) => {
        const a = taps(p);
        let w = 0;
        for (let j = 0; j < a.length; j += 5) {
          const k = a[j];
          if (after[k] < reference[k]) w += 10 + reference[k] - after[k];
          else if (after[k] < 1) w += 0.05;
        }
        return { i, w: w + rand() * 0.3 };
      })
      .sort((a, b) => b.w - a.w);
    const order = relevance.slice(0, depth).map(x => x.i);
    let beam = [rank(root)];
    for (const i of order) {
      if (stop()) return;
      const next = beam.slice();
      for (const { s } of beam) {
        const p = s[i],
          step = c.fine.step * pick([0.3, 1, 2]);
        const k = pick([0.004, 0.012, 0.025]);
        const candidates = [shift(p, 0, 0, 0, 1 + k, 1), shift(p, 0, 0, 0, 1, 1 + k), shift(p, 0, 0, 0, 1 - k, 1 - k)];
        for (const sign of [-1, 1]) {
          candidates.push(shift(p, step * sign, 0, 0, 1, 1), shift(p, 0, step * sign, 0, 1, 1), shift(p, 0, 0, sign * k * 55, 1, 1));
        }
        for (const q of candidates)
          if (contained(q, c.shape)) {
            const a = s.slice();
            a[i] = q;
            next.push(rank(a));
          }
        if (i > 0) {
          const a = s.slice();
          [a[i - 1], a[i]] = [a[i], a[i - 1]];
          next.push(rank(a));
        }
      }
      next.sort((a, b) => b.value - a.value);
      beam = [next[0], next[1] ?? next[0], pick(next)];
    }
    for (const b of beam) if (await submit(b.s, type)) break;
  }
  while (!stop()) {
    const { stack: s, best } = current(),
      pass = ++stats.passes;
    const reference = score(s, true).flags;
    const gaps = rimGaps(s, c.shape, 32);
    const candidates = rimPoses(c.shape, gaps, mats, pass * 397, 3200);
    const pool = candidates
      .map(p => decoToPose(roundDeco(layer(p, 0)), c))
      .filter(p => contained(p, c.shape))
      .map(p => rank([p, ...s]))
      .sort((a, b) => b.value - a.value);
    if (stop()) break;
    if (pool.length) {
      const count = Math.min(pool.length, [1, 5, 1, 10][(pass - 1) % 4]);
      let work = s.slice();
      const remaining = pool.slice(0, 30);
      for (let j = 0; j < count && !stop(); j++) {
        const idx = j === 0 ? Math.floor(rand() ** 2 * Math.min(6, remaining.length)) : Math.floor(rand() * remaining.length);
        work.unshift(remaining.splice(idx, 1)[0].s[0]);
      }
      stats.peak = Math.max(stats.peak || 40, work.length);
      // Re-score every possible retirement after each removal, including earlier
      // insertions. Keep one inserted pose to avoid simply undoing the experiment.
      while (work.length > 40 && !stop()) {
        const all = [];
        for (let i = 1; i < work.length; i++) all.push(rank(work.filter((_, j) => j !== i)));
        all.sort((a, b) => b.value - a.value);
        if (work.length === 41) {
          const method = count === 1 ? 'one' : 'bulk' + count;
          for (const a of all.slice(0, 4)) if (await submit(a.s, method)) break;
          if (current().best === best) await repair(all[0].s, reference, 3 + (pass % 6), method + 'Repair');
        }
        work = all[0].s;
      }
    }
    if (stop() || current().best !== best) continue;
    await repair(s, reference, 3 + (pass % 6), 'localBeam');
    if (current().best !== best) continue;
    // Probe moves below coarse grid resolution against the full compositor.
    for (let j = 0; j < 24 && !stop(); j++) {
      const a = s.slice(),
        i = Math.floor(rand() * s.length),
        p = s[i],
        step = c.fine.step * pick([0.25, 0.5, 1]);
      const axis = pick([0, 1, 2, 3, 4]),
        sign = rand() < 0.5 ? -1 : 1;
      a[i] = shift(
        p,
        axis === 0 ? step * sign : 0,
        axis === 1 ? step * sign : 0,
        axis === 2 ? sign * 0.3 : 0,
        axis === 3 ? 1 + sign * 0.008 : 1,
        axis === 4 ? 1 + sign * 0.008 : 1
      );
      if (contained(a[i], c.shape) && (await submit(a, 'fine'))) break;
    }
  }
}
