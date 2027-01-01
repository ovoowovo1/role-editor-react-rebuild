import { randomSource } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { editTrials, neuralEditRank } from '../src/lib/conversion/black-fill-v2/editTrials';
import { rebuildRim } from '../src/lib/conversion/black-fill-v2/rebuildRim';
import { rimGaps, rimPoses } from '../src/lib/conversion/black-fill-v2/rimSearch';
import { composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure } from '../src/lib/conversion/black-fill-v2/qualityValidator';
/** node --import tsx scripts/black42.ts ACTION SOURCE RUN [CASE]
 * rim base edge → rebuild edge rebuilt → prepare rebuilt second
 * python scripts/optimizeBlackBoundary.py rebuilt second --multi
 * gpu rebuilt second → rim second finish → exportBlackFillV4.ts <hat> --v42
 * Independent comparisons: prepare base initial, GPU as above with base initial,
 * gpu base initial, and ml base ml after blackEditSamples.ts + trainBlackEdits.py.
 */
import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';

import fs from 'node:fs';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile } from '../src/test/blackFillAudit';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { patchFit } from '../src/lib/conversion/black-fill-v2/patchFit';
import { place, contained, footprint, toWorld } from '../src/lib/conversion/black-fill-v2/compositor';
import { validator, noExtraArtifacts } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { backdrop } from '../src/lib/conversion/black-fill-v2/backdrop';
import type { BlackFillV2Result, Pose } from '../src/lib/conversion/black-fill-v2/types';
const dir = 'reports/black-fill-visuals/V42/';
fs.mkdirSync(dir, { recursive: true });
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const options = {
  preferredLayerCount: 25,
  maxLayerCount: 25,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99,
  passes: 1
};
const tick = () => undefined;
const pool = await materials({ draft: fillCases.hat, atlas, parts, options }, tick);
const sprites = Object.fromEntries(
  pool.map(({ part, width, height, rgba, originX, originY, hull }) => [part.code, { width, height, originX, originY, hull, rgba: [...rgba] }])
);

const [action, source = 'base', run = 'initial', only] = process.argv.slice(2);
const cases: Record<string, unknown> = {};
for (const id of ['irregular', 'egg', 'hat'] as const) {
  if (only && id !== only) continue;
  const draft = fillCases[id],
    shape = analyzeShape(draft, 60)!;
  const doc = parseRoleBytes(fs.readFileSync(dir + '../V4.1/Skydow-' + id + '-V4.1.twrole')).role;
  const req = { parts, atlas, options, draft, underlay: doc.decorations.slice(25) };
  const validate = await validator(shape, req, tick);
  const stackOf = (list: BlackFillV2Result['decorations']) =>
    list
      .map(d =>
        place(pool.find(p => p.part.code === d.code)!, d, d.scaleX, d.scaleY, (d.rotation * Math.PI) / 180, {
          x: 0,
          y: 0
        })
      )
      .reverse();
  const ref = (await validate(stackOf(doc.decorations.slice(0, 25))))!;
  const read = (key: string) => JSON.parse(fs.readFileSync(dir + id + '-' + key + '.json', 'utf8'));
  const save = (key: string, value: unknown) => fs.writeFileSync(dir + id + '-' + key + '.json', JSON.stringify(value));
  save('base', ref.result);
  const input: BlackFillV2Result = read(source);
  const start = stackOf(input.decorations);
  if (action === 'prepare') {
    const grid = makeGrid(shape.polygon, shape.dump, shape.extent / 240);
    const contrast = await backdrop(req, grid, tick);
    cases[id] = {
      polygon: shape.polygon,
      grid: { ...grid, zone: [...grid.zone], contrast: contrast && [...contrast] },
      layers: input.decorations
    };
    continue;
  }
  const fine = { ...shape, grid: ref.grid, contrast: await backdrop(req, ref.grid, tick) };
  shape.contrast = await backdrop(req, shape.grid, tick);
  const grid = makeGrid(shape.polygon, shape.dump, shape.extent / 172);
  const coarse = { ...shape, grid, contrast: await backdrop(req, grid, tick) };
  const floor = run.startsWith('v5') ? read('finish') : ref.result;
  let best = input;
  const inspect = async (stack: Pose[]) => {
    if (stack.length > 25) return;
    const v = await validate(stack);
    if (!v) return;
    const r = v.result;
    if (r.coveredRatio > best.coveredRatio && noExtraArtifacts(floor, r)) {
      best = r;
      save(run, best);
      console.log(id, run, best.coveredRatio, best.leakSamples, best.exposedSamples);
    }
  };
  save(run, input);
  if (action === 'clean') {
    const rng = randomSource(Number(process.argv[6] || 517)),
      grids = [24, 36].map(n => makeGrid(shape.polygon, shape.dump, 1 / n));
    const metrics = (s: Pose[], g: typeof grid) => measure(composite(s, g), g, 32);
    const original = grids.map(g => metrics(start, g));
    const minimum = grids.map(g => metrics(stackOf(floor.decorations), g));
    const g = grids[1],
      mask = new Uint8Array(g.zone.length);
    measure(composite(start, g), g, 32, mask);
    const tally = start
      .map((p, index) => {
        let n = 0;
        footprint(p, g, i => {
          if (mask[i] & 4) n++;
        });
        return { index, n };
      })
      .filter(a => a.n)
      .sort((a, b) => b.index - a.index);
    console.log(tally);
    let score = original[1].leakSamples;
    for (const { index } of tally.filter(a => [24, 16, 11, 0].includes(a.index))) {
      const p = start[index],
        center = toWorld(p, p.m.core);
      for (let j = 0; j < 400; j++) {
        const t = 0.0007 + 0.028 * rng() ** 2;
        const q = place(
          p.m,
          { x: center.x + t * (rng() - 0.5), y: center.y + t * (rng() - 0.5) },
          p.sx * (1 + t * (rng() - 0.5)),
          p.sy * (1 + t * (rng() - 0.5)),
          (p.deg * Math.PI) / 180 + t * (rng() - 0.5)
        );
        const trial = start.slice();
        trial[index] = q;
        const v = await validate(trial);
        if (!v || !noExtraArtifacts(input, v.result) || v.result.coveredRatio < input.coveredRatio) continue;
        const m = metrics(trial, g);
        if (m.leakSamples >= score || m.spillSamples || m.coveredRatio < minimum[1].coveredRatio || m.largestLeakArea >= 0.25) continue;
        const alt = metrics(trial, grids[0]);
        if (alt.leakSamples > original[0].leakSamples || alt.coveredRatio < minimum[0].coveredRatio || alt.spillSamples || alt.largestLeakArea >= 0.25)
          continue;
        best = v.result;
        score = m.leakSamples;
        save(run, best);
        console.log('clean', best.coveredRatio, best.leakSamples, alt.leakSamples, score);
      }
      if (score <= 96) break;
    }
  }
  if (action === 'gpu') {
    const candidates: { score: number; stack: Pose[] }[] = [];
    for (const frame of read(run + '-frames')) {
      const stack = input.decorations
        .map((d, i) => {
          const [x, y, sx, sy, a] = frame[i],
            m = pool.find(p => p.part.code === d.code)!;
          const make = (s: number) => place(m, { x, y }, sx * s, sy * s, a, { x: 0, y: 0 });
          if (contained(make(1), shape)) return make(1);
          let lo = 0.7,
            hi = 1;
          if (!contained(make(lo), shape)) return start[start.length - i - 1];
          for (let j = 0; j < 12; j++) {
            const mid = (lo + hi) / 2;
            if (contained(make(mid), shape)) lo = mid;
            else hi = mid;
          }
          return make(lo);
        })
        .reverse();
      await inspect(stack);
      const m = measure(composite(stack, grid), grid, 32);
      candidates.push({ score: m.coveredRatio - 1.5 * m.leakRatio, stack });
    }
    save(run + '-raw', best);
    const top = candidates.sort((a, b) => b.score - a.score);
    const diverse: typeof top = [];
    for (const q of top) {
      if (diverse.some(p => p.stack.reduce((v, t, i) => v + Math.hypot(t.x - q.stack[i].x, t.y - q.stack[i].y), 0) < 1)) continue;
      diverse.push(q);
      if (diverse.length === 4) break;
    }
    console.log(
      id,
      'GPU',
      best.coveredRatio,
      'before repair',
      diverse.map(q => q.score)
    );
    for (const q of diverse) {
      const stack = await contourFit(q.stack, coarse, 32, tick, inspect, 2, 80, 53);
      await contourFit(stack, fine, 32, tick, inspect, 1, 120);
    }
  }
  if (action === 'rim') {
    let working = start;
    for (let i = 0; i < 6; i++) {
      const seed = (run.startsWith('v5') ? 72011 : 3201) + i * 13;
      const gaps = rimGaps(working, coarse, 32);
      const poses = rimPoses(shape, gaps, pool.slice(0, 10), seed, 16000);
      console.log(id, i, gaps.length, poses.length);
      const trial = await contourFit(working, coarse, 32, tick, inspect, 1, 55, seed, { poses, seed });
      const improved = await contourFit(trial, fine, 32, tick, inspect, 1, 90, seed + 173);
      working = i % 2 ? stackOf(best.decorations) : improved;
    }
  }
  if (action === 'rebuild') {
    const frontier: { stack: Pose[]; score: number }[] = [];
    for (let i = 0; i < 16; i++) {
      const trial = await rebuildRim(stackOf(best.decorations), coarse, pool, 32, tick, inspect, i);
      const q = measure(composite(trial, grid), grid, 32);
      frontier.push({ stack: trial, score: q.coveredRatio - 2 * q.leakRatio });
    }
    for (const p of frontier.sort((a, b) => b.score - a.score).slice(0, 3)) await contourFit(p.stack, fine, 32, tick, inspect, 1, 90, 571);
  }
  if (action === 'detail') await patchFit(start, fine, 32, tick, () => best, inspect, 9073, 6, 560);
  if (action === 'patch') await patchFit(start, fine, 32, tick, () => best, inspect, 594303, 8, 380);
  if (action === 'ml') {
    const rank = neuralEditRank(JSON.parse(fs.readFileSync(dir + 'edits-model.json', 'utf8')));
    const results = [];
    for (let i = 0; i < 15; i++) {
      const choices = await editTrials(start, shape, pool, 32, tick, 333 + i, rank);
      if (!choices.length) continue;
      const row: number[] = [];
      for (const field of ['geo', 'score'] as const) {
        const choice = choices.sort((a, b) => b[field] - a[field])[0];
        const v = await validate(choice.trial);
        row.push(v && noExtraArtifacts(ref.result, v.result) ? v.result.coveredRatio - input.coveredRatio : 0);
        if (field === 'score') await inspect(choice.trial);
      }
      results.push(row);
    }
    save(run + '-pairs', results);
    console.log(
      id,
      results.length,
      results.reduce((v, x) => v + x[0], 0),
      results.reduce((v, x) => v + x[1], 0)
    );
  }
}
if (action === 'prepare') fs.writeFileSync(dir + source + '-input.json', JSON.stringify({ sprites, cases }));
