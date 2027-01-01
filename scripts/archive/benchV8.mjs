import fs from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { getCaseCtx, decoToPose, roundDeco, evaluateOne } from './v7/editorBridge.mjs';
import { composite, contained, footprint, layer } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure, noExtraArtifacts, lossless, visibleFlags } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { LineHistory } from '../src/lib/conversion/black-fill-v2/lineRepair';
import { repairBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import { rimGaps, rimPoses } from '../src/lib/conversion/black-fill-v2/rimSearch';
const compare = process.argv.includes('--compare9');
const dir = compare ? 'reports/v9/' : 'reports/v8/';
fs.mkdirSync(dir, { recursive: true });
const [id, route] = process.argv.slice(2);
if (!id || id === '--compare9') {
  const jobs = [];
  for (const name of ['hat', 'ribbon', 'contrast'])
    for (const v of compare ? ['v55', 'v8', 'v9'] : ['v55', 'v8']) {
      const p = spawn(process.execPath, [process.argv[1], name, v, ...(compare ? ['--compare9'] : [])], {
        stdio: 'inherit'
      });
      jobs.push(
        new Promise(resolve =>
          p.on('exit', code => {
            if (code !== 0) process.exitCode = 1;
            resolve();
          })
        )
      );
    }
  await Promise.all(jobs);
  process.exit(process.exitCode || 0);
}
const c = await getCaseCtx(id),
  g = c.fine;
const seed = JSON.parse(fs.readFileSync('reports/v7/runs/v55-' + id + '-15m.json'));
const restore = ds => ds.map(d => decoToPose(roundDeco(d), c)).reverse();
const history = new LineHistory();
let stack = restore(seed.decorations),
  best = await c.validate(stack);
history.publish(best);
const stats = { checks: 0, accepted: 0, passes: 0, screened: 0, reject: {}, moves: {} };
const file = dir + id + '-' + route;
function audit(v) {
  const e = evaluateOne(c, v.result.decorations);
  assert(e.legal);
  for (const k of ['coveredRatio', 'exposedSamples', 'leakSamples', 'visibleColorSamples', 'lineLength', 'spillSamples']) assert.equal(e[k], v.result[k], k);
}
audit(best);
assert.equal(best.result.coveredRatio, seed.eval.coveredRatio);
const start = performance.now(),
  now = () => performance.now() - start;
let next = 90000;
function save(ms) {
  const { decorations, ...metrics } = best.result;
  fs.writeFileSync(file + '-' + ms / 1000 + '.json', JSON.stringify({ id, route, ms, metrics, stats, decorations }));
  console.log(id, route, ms, metrics.coveredRatio, stats.accepted);
}
function stop() {
  if (next === 90000 && now() >= next) {
    save(next);
    next = 300000;
  }
  return now() >= 300000;
}
function accept(v, move) {
  if (stop()) return false;
  stats.checks++;
  const reject = key => {
    stats.reject[key] = (stats.reject[key] || 0) + 1;
    return false;
  };
  if (!v) return reject('invalid');
  const a = best.result,
    b = v.result;
  if (route === 'v9' && b.coveredRatio <= seed.eval.coveredRatio) return reject('baseline');
  if (b.decorations.length > 40 || b.coveredRatio < a.coveredRatio) return reject('coverage');
  if (!noExtraArtifacts(a, b) || b.visibleColorSamples > a.visibleColorSamples) return reject('artifacts');
  if (!history.allows(v) || b.lineLength > a.lineLength || b.lineCount > a.lineCount) return reject('lines');
  if (b.decorations.length < a.decorations.length && !lossless(best, v)) return reject('lossless');
  if (
    b.coveredRatio === a.coveredRatio &&
    b.visibleColorSamples === a.visibleColorSamples &&
    b.lineLength === a.lineLength &&
    b.exposedSamples === a.exposedSamples &&
    b.leakSamples === a.leakSamples &&
    b.decorations.length >= a.decorations.length
  )
    return reject('same');
  if (stop()) return false;
  best = v;
  history.publish(v);
  stack = restore(b.decorations);
  stats.accepted++;
  stats.moves[move] = (stats.moves[move] || 0) + 1;
  return true;
}
if (route === 'v55') {
  await repairBlackFill(c.request, seed.decorations, {
    repairRounds: 100000,
    stop,
    onVerified: v => accept(v, 'repair'),
    onProgress: p => (stats.solverLayouts = p.layouts)
  });
} else if (route === 'v9') {
  const { search } = await import('./searchV9.mjs');
  await search({ c, stop, accept, stats, current: () => ({ stack, best }) });
} else await rebuild();
assert(stop(), 'ended early');
save(300000);
audit(best);
async function rebuild() {
  let seed = 814;
  const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const pick = a => a[Math.floor(rand() * a.length)];
  const mats = [...c.matByCode.values()];
  const shift = (p, dx, dy, rot, kx, ky) =>
    decoToPose(
      roundDeco({
        ...layer(p, 0),
        x: p.x + dx,
        y: p.y + dy,
        rotation: p.deg + rot,
        scaleX: p.sx * kx,
        scaleY: p.sy * ky
      }),
      c
    );
  while (!stop()) {
    const base = best,
      s = stack.slice(),
      n = s.length,
      links = [],
      seen = new Set();
    stats.passes++;
    const taps = s.map(p => {
      const bits = new Uint8Array(g.zone.length);
      footprint(p, g, (i, a) => {
        bits[i] = Math.round(a[3]);
      });
      return bits;
    });
    for (let j = 0; j < n && !stop(); j++) {
      const px = composite(
          s.filter((_, k) => k !== j),
          g
        ),
        mask = new Uint8Array(g.zone.length);
      measure(px, g, 32, mask);
      let lost = 0,
        exposure = 0;
      const weight = new Float64Array(n);
      for (let i = 0; i < mask.length; i++) {
        if (!taps[j][i] || g.zone[i] !== 1) continue;
        const k = 4 * i;
        const flags = mask[i] | visibleFlags(px[k], px[k + 1], px[k + 2], px[k + 3], 32, c.bg, k);
        const color = flags & ~base.mask[i] & 14;
        const hole = base.mask[i] & 1 && !(flags & 1);
        if (color) exposure++;
        if (hole) lost++;
        if (color || hole) for (let h = 0; h < n; h++) if (h !== j && taps[h][i]) weight[h] += ((color ? 8 : 1) * taps[h][i]) / 255;
      }
      const near = s
        .map((_, i) => i)
        .filter(i => weight[i] > 0)
        .sort((a, b) => weight[b] - weight[a]);
      links.push({ j, near, lost, exposure, cost: lost + 8 * exposure });
    }
    if (stop()) break;
    links.sort((a, b) => a.cost - b.cost);
    if (!stats.initial) stats.initial = links;
    const gaps = rimGaps(s, c.shape, 32);
    const pool = rimPoses(c.shape, gaps, mats, seed++ & 0xffffff, 2200)
      .map(p => {
        let gain = 0,
          tint = 0;
        footprint(p, g, (i, a) => {
          if (g.zone[i] !== 1 || base.mask[i] & 1) return;
          if (a[3] > 244 && Math.max(a[0], a[1], a[2]) <= 32) gain++;
          else if (a[3] > 24) tint++;
        });
        return { p, score: gain - tint * 0.35 };
      })
      .sort((a, b) => b.score - a.score);
    const submit = async (trial, type) => {
      stats.screened++;
      if (trial.some(p => !contained(p, c.shape))) return false;
      const key = trial.map(p => [p.m.part.code, p.x, p.y, p.deg, p.sx, p.sy].join(',')).join('|');
      if (seen.has(key)) return false;
      seen.add(key);
      return accept(await c.validate(trial), type);
    };
    for (let t = 0; t < 480 && !stop() && best === base; t++) {
      const { j, near } = t % 5 === 0 ? links[Math.floor(rand() ** 2 * 8)] : t < 200 ? links[Math.floor(t / 5) % n] : pick(links);
      const h = near.length ? pick(near.slice(0, 3)) : null;
      const trial = s.slice();
      let type = 'single';
      const step = pick([0.25, 0.5, 1, 1.5]) * g.step;
      const angle = rand() * Math.PI * 2;
      const dx = Math.cos(angle) * step,
        dy = Math.sin(angle) * step;
      const rot = (rand() - 0.5) * 1.5;
      const k = 1 + rand() * 0.018;
      if (t % 5 === 0 && pool.length) {
        // Insert behind the stack, then retire a low-cost layer and stretch its neighbour.
        trial.unshift(pool[Math.floor(rand() ** 3 * Math.min(15, pool.length))].p);
        if (h !== null && rand() < 0.7) trial[h + 1] = shift(s[h], 0, 0, 0, k, k);
        trial.splice(j + 1, 1);
        type = 'insert';
      } else if (t % 5 === 1 && h !== null) {
        trial[j] = shift(s[j], dx, dy, 0, 1, 1);
        trial[h] = shift(s[h], dx, dy, 0, 1, 1);
        type = 'joint';
      } else if (t % 5 === 2 && h !== null) {
        trial[j] = shift(s[j], 0, 0, rot, k, 1);
        trial[h] = shift(s[h], 0, 0, -rot, 1, k);
        type = 'stretch';
      } else if (t % 5 === 3) {
        const q = pick([0, 1, 2, 3]);
        trial[j] = shift(s[j], q === 0 ? dx : 0, q === 0 ? dy : 0, q === 1 ? rot : 0, q === 2 ? k : 1, q === 3 ? k : 1);
      } else {
        const sign = rand() < 0.5 ? 1 : -1;
        trial[j] = shift(s[j], 0, 0, 0, 1 + sign * 0.01, 1);
        if (h !== null && rand() < 0.5) {
          trial[h] = shift(s[h], 0, 0, 0, 1, 1 - sign * 0.01);
          type = 'pair';
        }
      }
      await submit(trial, type);
    }
  }
}
