import fs from 'node:fs';
import { place, toWorld, contained, footprint, composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure, noExtraArtifacts } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import type { Pose, Shape } from '../src/lib/conversion/black-fill-v2/types';
import { randomSource } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { backdrop } from '../src/lib/conversion/black-fill-v2/backdrop';
import type { Checkpoint } from '../src/lib/conversion/black-fill-v2/types';
import { time, dir, save, tick } from './black6Catalog';
import { id, uid, shape, req, validate, pack, metric, expired } from './black6Case';

const grid2 = makeGrid(shape.polygon, shape.dump, shape.extent / 174);
const grid3 = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
const middle = { ...shape, grid: grid2, contrast: await backdrop(req, grid2, tick) };
const fine = { ...shape, grid: grid3, contrast: await backdrop(req, grid3, tick) };
shape.contrast = await backdrop(req, shape.grid, tick);
// The published V5 layout is used only to set the comparison floor.
const floor = JSON.parse(fs.readFileSync(dir + 'V42/' + id + '-v5best.json', 'utf8'));
const judge = (r: any) => r.coveredRatio - 1.4 * r.leakRatio - 200 * r.backgroundLoss;

function setTag(value: string) {
  tag = value;
}
let best: any = null,
  valid: any = null,
  tag = '',
  checks = 0,
  published = 0;
const summary: any[] = [];
const inspect = async (s: Pose[]) => {
  if (s.length !== 25 || expired()) return false;
  const v = await validate(s);
  checks++;
  if (!v) return false;
  const r = v.result;
  if (!valid || r.coveredRatio > valid.coveredRatio) {
    valid = r;
    save(uid + '-diagnostic', { ...valid, tag, elapsed: time() });
  }
  if (!noExtraArtifacts(floor, r) || (best && r.coveredRatio <= best.coveredRatio)) return false;
  for (const resolution of [24, 36]) {
    const m = metric(s, makeGrid(shape.polygon, shape.dump, 1 / resolution));
    if (m.spillSamples || m.leakRatio > 0.005 || m.largestLeakArea >= 0.25) return false;
  }
  best = r;
  published++;
  save(uid + '-legal', { ...best, tag, elapsed: time() });
  console.log(uid, tag, r.coveredRatio, r.leakSamples, r.exposedSamples, time());
  return true;
};
type Item = { s: Pose[]; source: string; score: number; coverage: number; leak: number; loss: number };
const score = (s: Pose[], source: string): Item => {
  const p = composite(s, grid2),
    m = measure(p, grid2, 32);
  let loss = 0;
  if (middle.contrast) for (let i = 0; i < grid2.zone.length; i++) loss += Math.max(0, middle.contrast[i] * (1 - p[i * 4 + 3] / 255) - 0.045) ** 2;
  loss /= grid2.total;
  return {
    s,
    source,
    score: judge({ ...m, backgroundLoss: loss }),
    coverage: m.coveredRatio,
    leak: m.leakSamples,
    loss
  };
};
const different = (a: Pose[], b: Pose[]) => a.reduce((v, p, i) => v + Math.min(2, Math.hypot(p.x - b[i].x, p.y - b[i].y)), 0) > 3;
function select(items: Item[], count: number) {
  const out: Item[] = [];
  for (const it of [...items].sort((a, b) => b.score - a.score)) {
    if (out.every(x => different(x.s, it.s))) out.push(it);
    if (out.length >= count) break;
  }
  return out;
}
function record(items: Item[], phase: string) {
  const top = select(items, 1)[0];
  summary.push({
    phase,
    elapsed: time(),
    checks,
    published,
    raw: top?.coverage,
    leak: top?.leak,
    loss: top?.loss,
    legal: best?.coveredRatio,
    diagnostic: valid?.coveredRatio
  });
  console.log(uid, summary.at(-1));
  save(uid + '-refine', summary);
  save(
    uid + '-' + phase,
    select(items, 16).map(({ s, ...v }) => ({ ...v, poses: s.map(pack) }))
  );
}
async function repair(
  start: Pose[],
  fine: Shape,
  threshold: number,
  tick: Checkpoint,
  inspect: (trial: Pose[]) => Promise<unknown>,
  seed: number,
  rounds = 1,
  attempts = 80
) {
  const rng = randomSource(seed);
  const shape = fine,
    g = fine.grid,
    contrast = fine.contrast;

  const stack = start.slice();
  for (let round = 0; round < rounds; round++) {
    for (let j = 0; j < stack.length; j++) {
      const index = round % 2 ? j : stack.length - 1 - j;
      const p = stack[index],
        c = toWorld(p, p.m.core);
      const corners = p.m.hull.map(q => toWorld(p, q));
      const extent = Math.max(...corners.map(q => Math.hypot(q.x - c.x, q.y - c.y)));
      const pad = extent * 0.23 + g.step;
      const xl = Math.max(0, Math.floor((Math.min(...corners.map(q => q.x)) - pad - g.x) / g.step));
      const yl = Math.max(0, Math.floor((Math.min(...corners.map(q => q.y)) - pad - g.y) / g.step));
      const w = Math.min(g.width - xl, Math.ceil((Math.max(...corners.map(q => q.x)) + pad - g.x) / g.step) - xl);
      const h = Math.min(g.height - yl, Math.ceil((Math.max(...corners.map(q => q.y)) + pad - g.y) / g.step) - yl);
      if (w <= 0 || h <= 0) continue;
      const zone = new Uint8Array(w * h),
        bg = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        const k = (y + yl) * g.width + xl;
        zone.set(g.zone.subarray(k, k + w), y * w);
        if (contrast) bg.set(contrast.subarray(k, k + w), y * w);
      }
      const sub = { ...g, x: g.x + xl * g.step, y: g.y + yl * g.step, width: w, height: h, zone };
      const below = composite(stack.slice(0, index), sub);
      const above = stack.slice(index + 1);
      // A fully opaque foreground makes any change to the lower pixel immaterial.
      const fixed = composite(above, sub);
      const mask = new Float32Array(w * h * 4);
      for (let i = 0; i < w * h; i++) if (fixed[i * 4 + 3] === 255) mask[4 * i + 3] = 1;
      const buffer = below.slice();
      const over = above.map(a => {
        const data: number[] = [];
        footprint(a, sub, (i, v) => {
          if (zone[i] === 1 && mask[4 * i + 3] !== 1) data.push(i, ...v);
        });
        return new Float64Array(data);
      });
      function blend(i: number, r: number, b: number, t: number, alpha: number) {
        const k = 4 * i,
          a = alpha / 255,
          back = (buffer[k + 3] / 255) * (1 - a),
          out = a + back;
        buffer[k] = Math.round((r * a + buffer[k] * back) / out);
        buffer[k + 1] = Math.round((b * a + buffer[k + 1] * back) / out);
        buffer[k + 2] = Math.round((t * a + buffer[k + 2] * back) / out);
        buffer[k + 3] = Math.round(out * 255);
      }
      function score(q: Pose) {
        buffer.set(below);
        footprint(
          q,
          sub,
          (i, v) => {
            if (zone[i] === 1) blend(i, v[0], v[1], v[2], v[3]);
          },
          mask
        );
        for (const a of over) for (let k = 0; k < a.length; k += 5) blend(a[k], a[k + 1], a[k + 2], a[k + 3], a[k + 4]);
        let cov = 0,
          leak = 0,
          loss = 0,
          count = 0;
        for (let i = 0; i < w * h; i++) {
          if (zone[i] !== 1 || mask[4 * i + 3] === 1) continue;
          const k = i * 4,
            a = buffer[k + 3],
            hi = Math.max(buffer[k], buffer[k + 1], buffer[k + 2]),
            ch = hi - Math.min(buffer[k], buffer[k + 1], buffer[k + 2]);
          if (a >= 245 && hi <= threshold && ch <= 12) cov++;
          if (a >= 100 && (hi > threshold + 16 || ch > 18)) leak++;
          const e = bg[i] * (1 - a / 255);
          loss += Math.max(0, e - 0.045) ** 2;
          if (e > 30 / 255) count++;
        }
        return { cov, leak, loss, count };
      }
      const before = score(p),
        choices = [];
      if (!before.leak && before.count < 1 && round < rounds - 1) continue;
      for (let i = 0; i < attempts; i++) {
        if (i % 8 === 0) {
          const pause = tick('optimize', 8);
          if (pause) await pause;
        }
        const f = 0.001 + 0.119 * rng() ** 2,
          dx = (rng() - 0.5) * f * extent,
          dy = (rng() - 0.5) * f * extent;
        const q = place(
          p.m,
          { x: c.x + dx, y: c.y + dy },
          p.sx * (1 + f * (rng() * 2 - 1)),
          p.sy * (1 + f * (rng() * 2 - 1)),
          (p.deg * Math.PI) / 180 + f * (rng() * 2 - 1)
        );
        if (!contained(q, shape)) continue;
        if (
          q.m.hull.some(local => {
            const pt = toWorld(q, local);
            return pt.x < sub.x || pt.y < sub.y || pt.x > sub.x + w * g.step || pt.y > sub.y + h * g.step;
          })
        )
          continue;
        const v = score(q);
        const gain = v.cov - before.cov + 150 * (before.leak - v.leak) + 2.5 * (before.count - v.count) + 950 * (before.loss - v.loss);
        if (gain > 0.0001 && v.leak <= before.leak) choices.push({ q, gain });
      }
      if (choices.length) stack[index] = choices.sort((a, b) => b.gain - a.gain)[0].q;
    }
    await inspect(stack.slice());
  }
  return stack;
}
export { grid2, grid3, middle, fine, floor, judge, best, valid, tag, setTag, inspect, type Item, score, different, select, record, repair };
