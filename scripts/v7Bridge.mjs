import fs from 'node:fs';
import { solveBlackFill, repairBlackFill } from '../src/lib/conversion/black-fill-v2/solver.ts';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { decodePngFile } from '../src/test/blackFillAudit.ts';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parts.find(p => p.code === 'skydow_deco_302');
const options = {
  preferredLayerCount: 40,
  maxLayerCount: 40,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99
};
import readline from 'node:readline';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { closingBases, layoutDictionary } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { graphSearch } from '../src/lib/conversion/black-fill-v2/occlusionGraph';
import { contract } from '../src/lib/conversion/black-fill-v2/occlusionPlanner';
import { gzipSync } from 'node:zlib';
import { buildLegacyCompactPayload } from '../src/lib/serialization/legacyTwroleExport';
import { buildLayerOrder } from '../src/lib/editor/layerOrdering';
import { createDefaultRole } from '../src/mock/options';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { describe } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { composite, contained, place, layer } from '../src/lib/conversion/black-fill-v2/compositor';
import { validator, measure, visibleFlags, isExposed, MAX_LEAK, MAX_PATCH } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { detectLines } from '../src/lib/conversion/black-fill-v2/lineRepair';
import { backdropPixels } from '../src/lib/conversion/black-fill-v2/backdrop';
const id = process.argv[2],
  dir = 'reports/v7/' + id + '-';
if (!Object.hasOwn(fillCases, id)) throw Error('fixture');
const underlay =
  id === 'hat'
    ? parseRoleBytes(fs.readFileSync('reports/black-fill-visuals/V5/Skydow-hat-V5.twrole')).role.decorations.slice(25)
    : id === 'contrast' && base
      ? [
          {
            id: 'base',
            assetId: base.id,
            code: base.code,
            name: 'base',
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            visible: true,
            opacity: 1
          }
        ]
      : [];
const req = { draft: fillCases[id], options, atlas, parts, underlay };
const shape = analyzeShape(req.draft, 60),
  g = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
const mats = parts.map(p => describe(p, req, 1)).filter(Boolean);
const tick = () => undefined,
  bg = await backdropPixels(req, g, tick),
  validate = await validator(shape, req, tick);
const pack = ds =>
  ds
    .slice()
    .reverse()
    .map(d => [mats.findIndex(m => m.part.code === d.code), d.x, d.y, d.scaleX, d.scaleY, d.rotation]);
const unpack = s => s.map(([i, x, y, a, b, d]) => place(mats[i], { x, y }, a, b, (d * Math.PI) / 180, { x: 0, y: 0 }));
const inside = s => s.length > 0 && s.length <= 40 && s.every(p => contained(p, shape));
const bytes = g.zone.length * 4;
function score(px, valid) {
  const mask = new Uint8Array(g.zone.length),
    m = measure(px, g, 32, mask);
  let exposed = 0,
    visible = 0;
  for (let i = 0; i < mask.length; i++)
    if (g.zone[i] === 1) {
      const k = i * 4,
        f = visibleFlags(px[k], px[k + 1], px[k + 2], px[k + 3], 32, bg, k);
      if (f) {
        mask[i] |= f;
        visible++;
        if (isExposed(f)) exposed++;
      }
    }
  const legal = valid && !m.spillSamples && m.leakRatio <= MAX_LEAK && m.largestLeakArea < MAX_PATCH && m.coveredRatio > 0;
  const lines = legal ? detectLines(mask, g) : [];
  return [Number(legal), m.coveredRatio, lines.reduce((n, l) => n + l.length, 0), exposed, m.leakSamples, visible, m.spillSamples, lines.length];
}
let pool;
async function call({ op, stacks, path, seconds, pass = 1 }) {
  if (op === 'cold') {
    // Geometry-only root generation. No existing character decoration stack is read.
    pool ??= await materials(req, tick);
    const roots = [];
    for (const m of pool.slice(0, 5)) {
      for (const base of closingBases(shape, m, pass * 0.119).slice(0, 4)) {
        const s = contract(base, shape);
        if (inside(s) && (await validate(s))) {
          roots.push(s);
          break;
        }
      }
    }
    if (!roots.length) return [];
    const list = await layoutDictionary(shape, pool.slice(0, 6), pass, tick);
    const results = [];
    async function inspect(s) {
      if (!inside(s)) return false;
      const v = await validate(s);
      if (!v) return false;
      results.push(v.result);
      return true;
    }
    const root = roots[(pass - 1) % roots.length];
    await inspect(root);
    await graphSearch(shape, pool, list, root, 32, 40, pass, tick, inspect);
    return results
      .sort((a, b) => b.coveredRatio - a.coveredRatio)
      .slice(0, 6)
      .map(v => pack(v.decorations));
  }
  if (op === 'warm') return pack(JSON.parse(fs.readFileSync('reports/v57/seed-' + id + '.json')).best.decorations);
  if (op === 'init') {
    const { zone, ...grid } = g;
    fs.writeFileSync(dir + 'zone.bin', zone);
    fs.writeFileSync(dir + 'bg.bin', Buffer.from((bg ?? new Float32Array(bytes)).buffer));
    fs.writeFileSync(dir + 'tex.bin', Buffer.concat(mats.map(m => Buffer.from(m.rgba))));
    return {
      grid,
      mats: mats.map(m => [m.width, m.height, m.originX, m.originY, m.core.x, m.core.y, m.hull.map(p => [p.x, p.y]), m.part.code])
    };
  }
  if (op === 'start') {
    let last;
    const t = performance.now();
    await solveBlackFill(req, {
      stop: () => performance.now() - t >= seconds * 1000,
      onProgress: p => {
        if (p.best && performance.now() - t <= seconds * 1000) last = p.best;
      }
    });
    return pack(last.decorations);
  }
  if (op === 'fixture') return pack(JSON.parse(fs.readFileSync('reports/v57/v55-' + id + '-' + seconds + '.json')).best.decorations);
  const ss = stacks.map(unpack);
  if (op === 'inside') return ss.map(inside);
  if (op === 'export') {
    if (!/^[A-Za-z0-9-]+$/.test(path)) throw Error('name');
    const s = ss[0],
      v = await validate(s);
    if (!v || !inside(s)) throw Error('invalid output');
    const d = [...s.slice().reverse().map(layer), ...underlay];
    const doc = id === 'hat' ? parseRoleBytes(fs.readFileSync('reports/black-fill-visuals/V5/Skydow-hat-V5.twrole')).role : createDefaultRole('skydow');
    const payload = buildLegacyCompactPayload({ ...doc, decorations: d, groups: [], layerOrder: buildLayerOrder(d) });
    const data = Buffer.concat([Buffer.from([0, 1]), gzipSync(JSON.stringify(payload))]);
    const restored = parseRoleBytes(data).role.decorations;
    const px = composite(s, g);
    if (restored.length !== d.length || !Buffer.from(px).equals(Buffer.from(composite(unpack(pack(restored.slice(0, s.length))), g)))) throw Error('roundtrip');
    const bg2 = await backdropPixels({ ...req, underlay: restored.slice(s.length) }, g, tick);
    if (bg && !Buffer.from(bg.buffer).equals(Buffer.from(bg2.buffer))) throw Error('backdrop');
    fs.writeFileSync(dir + path + '.twrole', data);
    fs.writeFileSync(dir + path + '.raw', px);
    return score(px, true);
  }
  const raster = op === 'gpu' ? fs.readFileSync(dir + 'cuda.bin') : null;
  if (raster && raster.length !== bytes * ss.length) throw Error('raster length');
  return ss.map((s, i) => score(raster ? raster.subarray(i * bytes, (i + 1) * bytes) : composite(s, g), inside(s)));
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const result = await call(JSON.parse(line));
  console.log(JSON.stringify(result));
}
