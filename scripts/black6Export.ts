import { catalog, tick, input } from './black6Catalog';
import { place } from '../src/lib/conversion/black-fill-v2/compositor';
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { buildLegacyCompactPayload } from '../src/lib/serialization/legacyTwroleExport';
import { buildLayerOrder } from '../src/lib/editor/layerOrdering';
import { filterPartOptionsByCamp, createDefaultRole } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile, renderDecorations, auditBilinearWebglComposite } from '../src/test/blackFillAudit';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { noExtraArtifacts, measure, validator } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import type { DecorationLayer } from '../src/types/role';

const deliver = process.argv[2] === 'best',
  polished = true,
  version = deliver ? 'V6' : 'V6-experiment';
const dir = 'reports/black-fill-visuals/',
  out = dir + version + '/';
fs.mkdirSync(out, { recursive: true });
const read = (key: string) => JSON.parse(fs.readFileSync(dir + key + '.json', 'utf8'));
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const doc = parseRoleBytes(fs.readFileSync(dir + 'V5/Skydow-hat-V5.twrole')).role;
if (doc.camp !== 'skydow' || doc.decorations.at(-1)?.code !== 'skydow_xmas_deco_03') throw Error('Wrong hat');
const rows = [];
for (const id of ['hat', 'egg', 'ribbon', 'concave', 'irregular'] as const) {
  if (polished && (id === 'ribbon' || id === 'concave')) continue;
  const base = id === 'hat' ? [doc.decorations.at(-1)!] : [];
  const shape = analyzeShape(fillCases[id], 60)!;
  const g = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const render = (d: DecorationLayer[]) => Buffer.from(renderDecorations(d, parts, atlas, g.x, g.y, g.width, g.height, g.step));
  const full = (d: DecorationLayer[]) => Buffer.from(renderDecorations(d, parts, atlas, -60, -60, 1440, 1440, 1 / 12));
  const source = read('V42/' + id + '-v5best');
  const choices = ['B', 'BC', 'X', 'Y', 'Z', 'S', 'T', 'U', 'V', 'W']
    .map(mode => 'V6-data/' + id + '-' + mode + '-legal')
    .filter(k => fs.existsSync(dir + k + '.json'))
    .map(k => ({ ...read(k), origin: k }))
    .filter(r => r.decorations.length === 25 && noExtraArtifacts(source, r) && r.leakSamples <= (id === 'hat' ? 10 : 0))
    .sort((a, b) => b.coveredRatio - a.coveredRatio);
  if (!choices.length) throw Error(id);
  const best = deliver && choices[0].coveredRatio <= source.coveredRatio ? source : choices[0];
  const d = [...best.decorations, ...base],
    role = id === 'hat' ? doc : createDefaultRole('skydow');
  const payload = buildLegacyCompactPayload({ ...role, decorations: d, groups: [], layerOrder: buildLayerOrder(d) });
  const file = out + 'Skydow-' + id + '-' + (deliver ? 'best' : version) + '.twrole';
  if (best === source) fs.copyFileSync(dir + 'V5/Skydow-' + id + '-V5.twrole', file);
  else fs.writeFileSync(file, Buffer.concat([Buffer.from([0, 1]), gzipSync(JSON.stringify(payload))]));
  const restored = parseRoleBytes(fs.readFileSync(file)).role;
  const layers = restored.decorations.slice(0, best.decorations.length);
  if (
    restored.camp !== 'skydow' ||
    restored.decorations.length !== d.length ||
    !full(restored.decorations).equals(full(d)) ||
    !render(layers).equals(render(best.decorations))
  )
    throw Error('Round-trip ' + id);
  const verify = await validator(shape, { ...input, draft: fillCases[id], underlay: base }, tick);
  const verified = await verify(
    layers
      .slice()
      .reverse()
      .map(p =>
        place(catalog.find(m => m.part.code === p.code)!, p, p.scaleX, p.scaleY, (p.rotation * Math.PI) / 180, {
          x: 0,
          y: 0
        })
      )
  );
  if (
    !verified ||
    !noExtraArtifacts(source, verified.result) ||
    verified.result.exposedSamples !== best.exposedSamples ||
    verified.result.backgroundLoss !== best.backgroundLoss
  )
    throw Error('Backdrop ' + id);
  const audit = auditBilinearWebglComposite(layers, parts, atlas, fillCases[id], 32, 1 / 12);
  const actual = measure(render(layers), g, 32);
  if (
    audit.outsideVisiblePixels ||
    actual.spillSamples ||
    actual.leakRatio > 0.005 ||
    actual.largestLeakArea >= 0.25 ||
    actual.coveredRatio !== best.coveredRatio ||
    actual.leakSamples !== best.leakSamples
  )
    throw Error('Audit ' + id);
  const dense = [];
  if (polished)
    for (const resolution of [24, 36]) {
      const finer = makeGrid(shape.polygon, shape.dump, 1 / resolution);
      const px = renderDecorations(layers, parts, atlas, finer.x, finer.y, finer.width, finer.height, finer.step);
      const check = measure(px, finer, 32);
      if (check.spillSamples || check.leakRatio > 0.005 || check.largestLeakArea >= 0.25) throw Error('Dense audit ' + id);
      dense.push({ resolution, ...check });
    }
  const row = {
    id,
    origin: best.origin || 'V5',
    ...(polished ? { dense } : {}),
    ...actual,
    count: layers.length,
    exposed: best.exposedSamples,
    loss: best.backgroundLoss
  };
  rows.push(row);
  console.log(row);
}
fs.writeFileSync(out + 'audit.json', JSON.stringify(rows, null, 2));
