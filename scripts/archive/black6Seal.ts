import fs from 'node:fs';
import { place, toWorld, contained, footprint, composite } from '../src/lib/conversion/black-fill-v2/compositor';
import type { Pose } from '../src/lib/conversion/black-fill-v2/types';
import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';
import { patchFit } from '../src/lib/conversion/black-fill-v2/patchFit';
import { out, read, tick } from './black6Catalog';
import { id, shape, rng, pool, fast, unpack, metric, expired } from './black6Case';
import { grid2, grid3, fine, best, tag, setTag, inspect, type Item, score, select, record, repair } from './black6Quality';

// Re-open a terminal slot and score alternative seals with the actual rounded RGBA blend.
const buffer = new Float64Array(4);
const origin = shape.focus;
const radius = shape.radius;
function chooseTop(s: Pose[], original: Pose, tries: number) {
  const before = composite(s, grid3);
  const cost = (r: number, g: number, b: number, a: number) => {
    const hi = Math.max(r, g, b),
      ch = hi - Math.min(r, g, b);
    if (a >= 100 && (hi > 48 || ch > 18)) return -100 - 0.005 * hi;
    return a >= 245 && hi <= 32 && ch <= 12 ? 1 : 0;
  };
  const init = Float32Array.from(grid3.zone, (_, i) => cost(before[4 * i], before[4 * i + 1], before[4 * i + 2], before[4 * i + 3]));
  let high = -1e20,
    bestPose = original;
  function offer(p: Pose) {
    if (!contained(p, shape)) return;
    let score = 0;
    footprint(p, grid3, (i, v) => {
      if (grid3.zone[i] !== 1) return;
      const k = 4 * i,
        a = v[3] / 255,
        b = ((1 - a) * before[k + 3]) / 255,
        opacity = a + b;
      for (let j = 0; j < 3; j++) buffer[j] = Math.round((a * v[j] + b * before[k + j]) / opacity);
      score += cost(buffer[0], buffer[1], buffer[2], Math.round(255 * opacity)) - init[i];
    });
    if (score > high) {
      high = score;
      bestPose = p;
    }
  }
  offer(original);
  for (let i = 0; i < tries; i++) {
    const m = i % 3 === 0 ? original.m : i % 3 === 1 ? fast[Math.floor(rng() * fast.length)] : pool[Math.floor(rng() ** 3 * pool.length)];
    const size = (radius * (1.25 + rng() * 3.05)) / Math.sqrt(m.area);
    const ratio = Math.exp(1.55 * (rng() - 0.5));
    offer(
      place(
        m,
        { x: origin.x + (rng() - 0.5) * radius * 1.4, y: origin.y + (rng() - 0.5) * radius * 1.4 },
        size * ratio * (i % 2 ? -1 : 1),
        size / ratio,
        rng() * 6.283
      )
    );
  }
  for (const amount of [0.38, 0.22, 0.12, 0.07, 0.03, 0.012]) {
    const p = bestPose,
      c = toWorld(p, p.m.core);
    for (let i = 0; i < 55; i++) {
      const dx = (rng() - 0.5) * amount * radius * 2,
        dy = (rng() - 0.5) * amount * radius * 2;
      offer(
        place(
          p.m,
          { x: c.x + dx, y: c.y + dy },
          p.sx * (1 + (rng() * 2 - 1) * amount),
          p.sy * (1 + (rng() * 2 - 1) * amount),
          (p.deg * Math.PI) / 180 + amount * (rng() * 2 - 1)
        )
      );
    }
  }
  return bestPose;
}
const candidates: Item[] = [];
for (const variant of ['X', 'BC', 'B', 'Y', 'Z']) {
  for (const suffix of ['legal', 'diagnostic', 'exchange', 'polished', 'repair']) {
    const k = id + '-' + variant + '-' + suffix;
    if (!fs.existsSync(out + k + '.json')) continue;
    const v = read(k);
    if (Array.isArray(v)) {
      for (const t of v.slice(0, 5)) candidates.push(score(t.poses.map(unpack), variant + '-' + t.source));
    } else candidates.push(score(v.decorations.map((p: any) => unpack([p.code, p.x, p.y, p.scaleX, p.scaleY, p.rotation])).reverse(), variant + '-' + suffix));
  }
}
const leaders: Item[] = [];
for (const [i, row] of select(candidates, 8).entries()) {
  if (expired()) break;
  const original = row.s,
    prev = metric(original, grid3);
  const remove = original
    .map((p, i) => ({
      i,
      v: metric(
        original.filter((_, j) => i !== j),
        grid2
      )
    }))
    .sort((a, b) => b.v.coveredRatio - 0.6 * b.v.leakRatio - a.v.coveredRatio + 0.6 * a.v.leakRatio);
  setTag(row.source + '-base');
  await inspect(original);
  const proposals = [];
  for (const index of new Set([24, remove[0].i, remove[1].i, remove[2].i])) {
    const under = original.filter((_, j) => j !== index);
    const s = under.concat(chooseTop(under, original.at(-1)!, id === 'hat' ? 5000 : 500));
    const m = metric(s, grid3);
    setTag(row.source + '-seal' + index);
    await inspect(s);
    proposals.push({ s, m, score: m.coveredRatio - 0.0008 * m.leakSamples });
  }
  proposals.sort((a, b) => b.score - a.score);
  const s = proposals[0].s;
  console.log(id, i, prev.coveredRatio, prev.leakSamples, proposals[0].m.coveredRatio, proposals[0].m.leakSamples);
  setTag(row.source + '-exact');
  const repaired = await repair(s, fine, 32, tick, inspect, 791 + i * 42, 3, 90);
  const refined = await contourFit(repaired, fine, 32, tick, inspect, 1, 150, 179 + i);
  leaders.push(score(refined, tag));
  record(leaders, 'close');
}
if (best && !expired()) {
  setTag('patch');
  const s = best.decorations.map((d: any) => unpack([d.code, d.x, d.y, d.scaleX, d.scaleY, d.rotation])).reverse();
  await patchFit(s, fine, 32, tick, () => best, inspect, 7412, 4, 245);
}
record(leaders, 'final');
