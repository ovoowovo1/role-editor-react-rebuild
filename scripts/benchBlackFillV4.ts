import { makeRanker } from '../src/lib/conversion/black-fill-v2/ranker';
/** node --import tsx scripts/benchBlackFillV4.ts <hat.twrole> <v31|graph|ml|joint> [case ...] */
import fs from 'node:fs';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile, auditBilinearWebglComposite } from '../src/test/blackFillAudit';
import type { BlackFillV2Result } from '../src/lib/conversion/black-fill-v2/types';
const dir = 'reports/black-fill-visuals/';
fs.mkdirSync(dir, { recursive: true });
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parseRoleBytes(fs.readFileSync(process.argv[2])).role.decorations.at(-1)!;
if (base.code !== 'skydow_xmas_deco_03') throw Error('Wrong base');
const mode = process.argv[3];
const model = mode === 'ml' ? JSON.parse(fs.readFileSync(dir + 'ranker.json', 'utf8')) : null;
if (!['v31', 'graph', 'ml', 'joint'].includes(mode)) throw Error('Expected v31, graph, ml or joint');
const options = {
  preferredLayerCount: 25,
  maxLayerCount: 25,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99,
  passes: 1
};
for (const id of ['hat', 'egg', 'ribbon', 'concave', 'irregular'] as const) {
  if (process.argv.length > 4 && !process.argv.slice(4).includes(id)) continue;
  let first = 0,
    atTime: BlackFillV2Result | null = null;
  const input = { draft: fillCases[id], parts, atlas, underlay: id === 'hat' ? [base] : [], options };
  const start = performance.now();
  const r = await solveBlackFill(input, {
    variant: mode === 'v31' ? 'full' : undefined,
    graphOnly: mode === 'graph' || mode === 'ml',
    ranker: model ? makeRanker(model) : undefined,
    onProgress: p => {
      if (!p.best) return;
      if (p.best.decorations.length > 25 || p.best.spillSamples) throw Error('Invalid preview');
      first ||= p.elapsedMs;
      if (p.elapsedMs <= 5000) atTime = p.best;
    }
  });
  const time = Math.round(performance.now() - start);
  if (!r) throw Error(id);
  if (time <= 5000) atTime = r;
  const audit = auditBilinearWebglComposite(r.decorations, parts, atlas, input.draft, 32, 1 / 12);
  if (audit.outsideVisiblePixels || r.leakRatio > 0.005 || r.largestLeakArea >= 0.25) throw Error('Audit failed');
  fs.writeFileSync(dir + id + '-v4-' + mode + '.json', JSON.stringify({ ...r, first, time, atTime }));
  console.log(id, mode, r.coveredRatio, r.leakSamples, r.decorations.length, time);
}
