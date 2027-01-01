/** Run prepare, optimizeBlackBoundary.py base fine, then audit. */
import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';
import { relocateStroke } from '../src/lib/conversion/black-fill-v2/relocateStroke';
const goals = { hat: 0.87, egg: 0.85, irregular: 0.89 };
import fs from 'node:fs';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile } from '../src/test/blackFillAudit';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { place, contained } from '../src/lib/conversion/black-fill-v2/compositor';
import { validator, noExtraArtifacts } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { backdrop } from '../src/lib/conversion/black-fill-v2/backdrop';
import type { BlackFillV2Result, Pose } from '../src/lib/conversion/black-fill-v2/types';
const dir = 'reports/black-fill-visuals/V41/';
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
const cases: Record<string, unknown> = {};
const [task, source = 'base', target = 'fine', only] = process.argv.slice(2);
const audit = task === 'audit';
if (!audit && task !== 'prepare') throw Error('Expected prepare or audit');
if (![source, target].every(name => /^[a-z0-9_-]+$/i.test(name))) throw Error('Invalid experiment name');
for (const id of ['egg', 'irregular', 'hat'] as const) {
  if (only && only !== id) continue;
  const draft = fillCases[id],
    shape = analyzeShape(draft, 60)!;
  const doc = parseRoleBytes(fs.readFileSync(dir + '../V4/Skydow-' + id + '-V4.twrole')).role;
  const req = { parts, atlas, options, draft, underlay: doc.decorations.slice(25) };
  shape.contrast = await backdrop(req, shape.grid, tick);
  const validate = await validator(shape, req, tick);
  const asStack = (r: BlackFillV2Result) =>
    r.decorations
      .map(d =>
        place(pool.find(p => p.part.code === d.code)!, d, d.scaleX, d.scaleY, (d.rotation * Math.PI) / 180, {
          x: 0,
          y: 0
        })
      )
      .reverse();
  const reference = (await validate(asStack({ decorations: doc.decorations.slice(0, 25) } as BlackFillV2Result)))!.result;
  const input: BlackFillV2Result = source === 'base' ? reference : JSON.parse(fs.readFileSync(dir + id + '-' + source + '.json', 'utf8'));
  const grid = makeGrid(shape.polygon, shape.dump, shape.extent / 196);
  const contrast = await backdrop(req, grid, tick);
  cases[id] = {
    polygon: shape.polygon,
    grid: { ...grid, zone: [...grid.zone], contrast: contrast && [...contrast] },
    layers: input.decorations
  };
  if (source === 'base') fs.writeFileSync(dir + id + '-base.json', JSON.stringify(reference));
  if (!audit) continue;
  const fineGrid = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const fine = { ...shape, grid: fineGrid, contrast: await backdrop(req, fineGrid, tick) };
  // Explore private candidates first. A high-coverage frame may still
  // need its tint repaired before it can displace the original.
  let candidate = input,
    best = reference;
  const inspect = async (stack: Pose[]) => {
    if (stack.length !== reference.decorations.length) return;
    const v = await validate(stack);
    if (!v) return;
    const r = v.result;
    if (r.coveredRatio > candidate.coveredRatio) candidate = r;
    if (r.coveredRatio > best.coveredRatio && noExtraArtifacts(reference, r)) best = r;
  };
  await inspect(asStack(input));
  const history = JSON.parse(fs.readFileSync(dir + id + '-' + target + '-frames.json', 'utf8'));
  for (const frame of history) {
    const stack = input.decorations
      .map((d, i) => {
        const [x, y, sx, sy, a] = frame[i],
          m = pool.find(p => p.part.code === d.code)!;
        const make = (s: number) => place(m, { x, y }, sx * s, sy * s, a, { x: 0, y: 0 });
        const full = make(1);
        if (contained(full, shape)) return full;
        let lo = 0.75,
          hi = 1;
        if (contained(make(lo), shape)) {
          for (let k = 0; k < 11; k++) {
            const mid = (lo + hi) / 2;
            if (contained(make(mid), shape)) lo = mid;
            else hi = mid;
          }
          return make(lo);
        }
        return place(m, d, d.scaleX, d.scaleY, (d.rotation * Math.PI) / 180, { x: 0, y: 0 });
      })
      .reverse();
    await inspect(stack);
  }
  await contourFit(asStack(candidate), fine, 32, tick, inspect, 2, 100);
  await contourFit(asStack(best), fine, 32, tick, inspect, 2, 85, 41);
  await contourFit(asStack(best), fine, 32, tick, inspect, 6, 85, 247);
  const coarseGrid = makeGrid(shape.polygon, shape.dump, shape.extent / 180);
  const coarse = { ...shape, grid: coarseGrid, contrast: await backdrop(req, coarseGrid, tick) };
  if (best.coveredRatio < goals[id]) {
    await relocateStroke(asStack(best), shape, coarse, fine, pool, 32, tick, inspect);
    await contourFit(asStack(best), fine, 32, tick, inspect, 2, 85, 211);
  }
  console.log(id, reference.coveredRatio, best.coveredRatio, best.leakSamples, best.exposedSamples);
  fs.writeFileSync(dir + id + '-' + target + '.json', JSON.stringify(best));
}
if (!audit) fs.writeFileSync(dir + source + '-input.json', JSON.stringify({ sprites, cases }));
