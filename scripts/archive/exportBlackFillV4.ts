/** node --import tsx scripts/exportBlackFillV4.ts <reference.twrole> [--polished|--v42|--v5] */
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { buildLegacyCompactPayload } from '../src/lib/serialization/legacyTwroleExport';
import { buildLayerOrder } from '../src/lib/editor/layerOrdering';
import { filterPartOptionsByCamp, createDefaultRole } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile, renderDecorations, auditBilinearWebglComposite } from '../src/test/blackFillAudit';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { noExtraArtifacts, measure } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import type { DecorationLayer } from '../src/types/role';

const v5 = process.argv[3] === '--v5';
const v42 = v5 || process.argv[3] === '--v42';
const polished = v42 || process.argv[3] === '--polished',
  version = v5 ? 'V5' : v42 ? 'V4.2' : polished ? 'V4.1' : 'V4';
const dir = 'reports/black-fill-visuals/',
  out = dir + version + '/';
fs.mkdirSync(out, { recursive: true });
const read = (key: string) => JSON.parse(fs.readFileSync(dir + key + '.json', 'utf8'));
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const doc = parseRoleBytes(fs.readFileSync(process.argv[2])).role;
if (doc.camp !== 'skydow' || doc.decorations.at(-1)?.code !== 'skydow_xmas_deco_03') throw Error('Wrong hat');
const rows = [];
for (const id of ['hat', 'egg', 'ribbon', 'concave', 'irregular'] as const) {
  if (polished && (id === 'ribbon' || id === 'concave')) continue;
  const base = id === 'hat' ? [doc.decorations.at(-1)!] : [];
  const shape = analyzeShape(fillCases[id], 60)!;
  const g = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const render = (d: DecorationLayer[]) => Buffer.from(renderDecorations(d, parts, atlas, g.x, g.y, g.width, g.height, g.step));
  const full = (d: DecorationLayer[]) => Buffer.from(renderDecorations(d, parts, atlas, -60, -60, 1440, 1440, 1 / 12));
  const source = read(v5 ? 'V42/' + id + '-finish' : v42 ? 'V42/' + id + '-base' : polished ? 'V41/' + id + '-base' : id + '-v4-joint');
  const best = read(v5 ? 'V42/' + id + '-v5best' : v42 ? 'V42/' + id + '-finish' : polished ? 'V41/' + id + '-fine' : id + '-v4-joint-cuda');
  if (v42 && (!noExtraArtifacts(source, best) || best.leakSamples > (id === 'hat' ? 10 : 0))) throw Error('Artifact regression ' + id);
  if (best.coveredRatio < source.coveredRatio || best.decorations.length > 25) throw Error(id);
  const d = [...best.decorations, ...base],
    role = id === 'hat' ? doc : createDefaultRole('skydow');
  const payload = buildLegacyCompactPayload({ ...role, decorations: d, groups: [], layerOrder: buildLayerOrder(d) });
  const file = out + 'Skydow-' + id + '-' + version + '.twrole';
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0, 1]), gzipSync(JSON.stringify(payload))]));
  const restored = parseRoleBytes(fs.readFileSync(file)).role;
  const layers = restored.decorations.slice(0, best.decorations.length);
  if (
    restored.camp !== 'skydow' ||
    restored.decorations.length !== d.length ||
    !full(restored.decorations).equals(full(d)) ||
    !render(layers).equals(render(best.decorations))
  )
    throw Error('Round-trip ' + id);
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
