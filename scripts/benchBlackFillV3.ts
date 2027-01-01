/** node --import tsx scripts/benchBlackFillV3.ts [case ... | --underlays hooked.twrole forked.twrole] */
import { readFileSync } from 'node:fs';
import { solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { auditBilinearWebglComposite, decodePngFile } from '../src/test/blackFillAudit';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'third');
const base = parts.find(p => p.code === 'third_deco_302')!;
const options = { preferredLayerCount: 40, blackThreshold: 32, positionRange: 60, targetCoverage: 0.99, passes: 1 };
const args = process.argv.slice(2);
// The optional files supply only the decor below the hand-laid strokes.
// Do not include these supplementary cases in the fixed nine-case average.
function readUnderlay(file: string, expected: string[]) {
  const layers = parseRoleBytes(readFileSync(file)).role.decorations;
  const lower = layers.slice(-expected.length);
  if (lower.length !== expected.length || lower.some((d, i) => d.code !== expected[i])) throw Error('Unexpected reference underlay in ' + file);
  return lower;
}
if (args[0] === '--underlays' && args.length !== 3) throw Error('Expected the hooked and forked .twrole files');
const references =
  args[0] === '--underlays'
    ? new Map([
        ['hooked', readUnderlay(args[1], ['third_deco_302'])],
        ['forked', readUnderlay(args[2], ['third_deco_10', 'third_deco_10', 'third_deco_14', 'third_deco_304', 'third_deco_304'])]
      ])
    : undefined;
const rows = [];
for (const [id, draft] of Object.entries(fillCases)) {
  if (references ? !references.has(id) : args.length && !args.includes(id)) continue;
  const underlay =
    id === 'contrast'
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
      : references?.get(id);
  const run = async (baselineV2: boolean) => {
    let first: number | undefined;
    const start = performance.now();
    const result = await solveBlackFill(
      { draft, atlas, parts, underlay, options },
      {
        baselineV2,
        onProgress: p => {
          if (p.best) first ??= p.elapsedMs;
        }
      }
    );
    const elapsed = Math.round(performance.now() - start);
    if (!result) throw Error(id + ': no verified result');
    const audit = auditBilinearWebglComposite(result.decorations, parts, atlas, draft, 32, 1 / 12);
    if (audit.outsideVisiblePixels || audit.insideColorLeakPixels / audit.targetSamples > 0.005) process.exitCode = 1;
    return {
      layers: result.decorations.length,
      original: result.originalLayerCount,
      coverage: result.coveredRatio,
      leak: result.leakSamples,
      patch: result.largestLeakArea,
      spill: audit.outsideVisiblePixels,
      exposed: result.exposedSamples,
      background: result.backgroundLoss,
      first,
      elapsed
    };
  };
  const v2 = await run(true),
    v3 = await run(false);
  const saved = 100 * (1 - v3.layers / v2.layers);
  if (
    v3.coverage < v2.coverage ||
    v3.leak > v2.leak ||
    v3.patch > v2.patch ||
    v3.exposed > v2.exposed ||
    v3.background > v2.background ||
    v3.layers > v2.layers
  ) {
    console.error('Regression in ' + id);
    process.exitCode = 1;
  }
  console.log(JSON.stringify({ id, v2, v3, saved }));
  rows.push({
    id,
    v2: v2.layers,
    v3: v3.layers,
    saved: saved.toFixed(2),
    coverageV2: v2.coverage.toFixed(6),
    coverageV3: v3.coverage.toFixed(6),
    firstV2: v2.first,
    firstV3: v3.first,
    msV2: v2.elapsed,
    msV3: v3.elapsed
  });
}
if (!rows.length) throw Error('No matching cases');
console.table(rows);
const reduction = rows.reduce((sum, r) => sum + 100 * (1 - r.v3 / r.v2), 0) / rows.length;
console.log('Mean reduction %', reduction);
if (rows.length === Object.keys(fillCases).length && reduction < 15) {
  console.error('Mean reduction below 15%');
  process.exitCode = 1;
}
