/** Usage: node --import tsx scripts/benchBlackFillV2.ts role.twrole 蛋頭2.twrole */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { referenceDraft } from '../src/test/blackFillFixtures';
import { auditBilinearWebglComposite, decodePngFile, renderDecorations } from '../src/test/blackFillAudit';
import type { DecorationLayer } from '../src/types/role';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const render = (layers: DecorationLayer[]) => renderDecorations(layers, parts, atlas, -40, -40, 960, 960, 1 / 12);
function black(image: Uint8Array, i: number) {
  const hi = Math.max(image[i], image[i + 1], image[i + 2]);
  return image[i + 3] >= 245 && hi <= 32 && hi - Math.min(image[i], image[i + 1], image[i + 2]) <= 12;
}
const rows = [];
for (const [id, file, hash, budgets] of [
  ['hat', process.argv[2], '1cc2c47a0a51a4d7fd62659520719a6dcc4ddaa132d3e21e7cc7096b60c158d4', [25, 35]],
  ['egg', process.argv[3], '2a5e24e2a4af4ee2d00800c17eaa80b9cc9a4d1279c4fa1be4e083bbe9a9d099', [42, 50]]
] as const) {
  const source = fs.readFileSync(file);
  if (createHash('sha256').update(source).digest('hex') !== hash) throw Error(`Wrong reference file: ${file}`);
  const layers = parseRoleBytes(source).role.decorations;
  const target = (d: DecorationLayer) => d.code === 'skydow_deco_304';
  const fixed = layers.filter(d => !target(d));
  const split = layers.findIndex(target);
  const original = render(layers),
    base = render(fixed);
  const draft = referenceDraft(id);
  for (const budget of budgets) {
    const result = await solveBlackFill(
      {
        draft,
        atlas,
        parts,
        options: {
          preferredLayerCount: budget,
          blackThreshold: 32,
          positionRange: 60,
          targetCoverage: 0.99,
          passes: budget === budgets[0] ? 2 : 1
        }
      },
      { baselineV2: true }
    );
    if (!result) throw Error(`${id}: no result`);
    const test = render([...fixed.slice(0, split), ...result.decorations, ...fixed.slice(split)]);
    let intersection = 0,
      union = 0;
    for (let i = 0; i < test.length; i += 4) {
      if (black(base, i)) continue;
      const a = black(original, i),
        b = black(test, i);
      if (a && b) intersection++;
      if (a || b) union++;
    }
    const audit = auditBilinearWebglComposite(result.decorations, parts, atlas, draft, 32, 1 / 12);
    const iou = intersection / union;
    const leak = audit.insideColorLeakPixels / audit.targetSamples;
    rows.push({
      id,
      budget,
      layers: result.decorations.length,
      iou,
      coverage: result.coveredRatio,
      leak,
      spill: audit.outsideVisiblePixels
    });
    if (result.decorations.length > budget || iou < (budget === 25 ? 0.9 : 0.95) || leak > 0.005 || audit.outsideVisiblePixels) process.exitCode = 1;
  }
}
console.table(rows);
