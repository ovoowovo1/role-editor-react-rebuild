/** node --import tsx scripts/benchBlackFillV31.ts <hat.twrole> [hat|egg|ribbon|concave|irregular|contrast] */
import fs from 'node:fs';
import { solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile, auditBilinearWebglComposite } from '../src/test/blackFillAudit';
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parseRoleBytes(fs.readFileSync(process.argv[2])).role.decorations.at(-1)!;
if (base.code !== 'skydow_xmas_deco_03') throw Error('Unexpected underlay');
const output = 'reports/black-fill-visuals';
fs.mkdirSync(output, { recursive: true });
const bright = parts.find(p => p.code === 'skydow_deco_302') ?? parts.find(p => p.code === 'skydow_xmas_deco_03')!;
for (const id of ['hat', 'egg', 'ribbon', 'concave', 'irregular', 'contrast'] as const) {
  if (process.argv.length > 3 && !process.argv.slice(3).includes(id)) continue;
  const draft = fillCases[id],
    underlay = id === 'hat' ? [base] : id === 'contrast' ? [{ ...base, assetId: bright.id, code: bright.code, scaleX: 1, scaleY: 1, x: 0, y: 0 }] : undefined;
  const options = {
    preferredLayerCount: 25,
    maxLayerCount: 25,
    blackThreshold: 32,
    positionRange: 60,
    targetCoverage: 0.99,
    passes: 1
  };
  const rows = [];
  for (const variant of (id === 'hat' ? ['v3', 'prior', 'global', 'full'] : ['v3', 'full']) as ('v3' | 'prior' | 'global' | 'full')[]) {
    let first: number | undefined;
    const start = performance.now();
    const result = await solveBlackFill(
      { draft, atlas, parts, underlay, options },
      {
        variant,
        onProgress: p => {
          if (p.best) first ??= p.elapsedMs;
          if ((p.best?.decorations.length ?? 0) > 25) throw Error('Over budget preview');
        }
      }
    );
    if (!result) throw Error('No result for ' + id);
    const elapsed = Math.round(performance.now() - start);
    const { decorations, ...metrics } = result;
    const audit = auditBilinearWebglComposite(decorations, parts, atlas, draft, 32, 1 / 12);
    const row = {
      id,
      variant,
      first,
      elapsed,
      count: decorations.length,
      ...metrics,
      spillAudit: audit.outsideVisiblePixels
    };
    console.log(JSON.stringify(row));
    rows.push(row);
    fs.writeFileSync(output + '/' + id + '-' + variant + '.json', JSON.stringify(result));
    if (
      row.count > 25 ||
      row.spillSamples ||
      row.spillAudit ||
      row.coveredRatio < rows[0].coveredRatio ||
      (id === 'hat' && variant === 'full' && (row.coveredRatio < 0.843 || row.leakSamples > 32))
    )
      process.exitCode = 1;
  }
  fs.writeFileSync(output + '/' + id + '-stats.json', JSON.stringify(rows, null, 2));
}
