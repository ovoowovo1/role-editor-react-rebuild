import { readFileSync, writeFileSync } from 'node:fs';
import { refineThird } from '../src/lib/conversion/black-fill-v2/thirdOptimize';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { decodePngFile } from '../src/test/blackFillAudit';
import { outline } from '../src/test/blackFillFixtures';
import { describe } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { analyzeShape } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { ensureBlackFillWasm } from '../src/lib/conversion/black-fill-v2/wasmKernel';
import { createVerifier } from '../src/lib/conversion/black-fill-v2/precision';
import { restoreSeedStack } from '../src/lib/conversion/black-fill-v2/solver';
import { buildBlackAreaFillDiagnostics, stringifyDiagnostics } from '../src/lib/conversion/blackAreaFillDiagnostics';
import type { FillRequest } from '../src/lib/conversion/black-fill-v2/types';
import { growThirdWave } from '../src/lib/conversion/black-fill-v2/thirdWave';
import { noExtraArtifacts } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { improvesWhite } from '../src/lib/conversion/black-fill-v2/whitePrecision';

// tsx scripts/replayWhiteThird.ts <straight single-pocket diagnostics> [output.json] [--compact 999]
const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { blackThreshold, minDecoScale, concentrateCyan, maxLeakPercent } = input.options;
const maxLeakRatio = maxLeakPercent / 100;
if (
  input.mode !== 'white(third)' ||
  input.dumps.length !== 1 ||
  input.target.edges?.length ||
  input.dumps[0].edges?.length ||
  input.decorations.nonDefault?.length ||
  input.decorations.rows.some((row: unknown[]) => row[0] !== 'third_deco_45')
) {
  throw Error('Expected Third 45 straight single-pocket diagnostics with visible, opaque layers');
}
const parts = filterPartOptionsByCamp('deco', 'third').filter(p => p.code === 'third_deco_45');
const req: FillRequest = {
  whiteCamp: 'third',
  parts,
  atlas: decodePngFile('public/assets/gaf/decorations.png'),
  mode: 'search',
  draft: { target: outline(input.target.pins), dump: outline(input.dumps[0].pins, 'd'), activeZone: 'target' },
  options: {
    preferredLayerCount: Infinity,
    blackThreshold,
    positionRange: 60,
    targetCoverage: 1,
    minDecoScale,
    maxLeakRatio,
    concentrateCyan
  }
};
const shape = analyzeShape(req.draft, 60)!;
const m = describe(parts[0], req, 0)!;
type Row = [string, number, number, number, number, number];
const restore = (rows: Row[]) =>
  restoreSeedStack(
    rows.map(([code, x, y, scaleX, scaleY, rotation]: Row, i: number) => ({
      id: String(i),
      assetId: m.part.id,
      name: code,
      visible: true,
      opacity: 1,
      code,
      x,
      y,
      scaleX,
      scaleY,
      rotation
    })),
    [m],
    req
  );
await ensureBlackFillWasm(true);
const stack = restore(input.decorations.rows);
if (stack.length !== input.decorations.rows.length) throw Error('Invalid input poses');
const verifier = createVerifier(req, shape, 128, [m], async () => {});
const initial = await verifier.check(stack);
if (typeof initial === 'string') throw Error(initial);
if (initial.result.verification?.total !== input.result.verification.total || initial.result.verification?.covered !== input.result.verification.covered)
  throw Error('Baseline mismatch');
console.log('Initial', initial.result.verification, initial.result.coveredRatio);
const compact = process.argv[4] === '--compact';
const budget = Number(process.argv[5] ?? 999);
if (compact && (!Number.isInteger(budget) || budget < 600 || budget > 999 || stack.length < budget || stack.length > 2048 || minDecoScale !== 0.05))
  throw Error('Invalid compact budget or layout');
const trial = compact
  ? await refineThird(shape, verifier.grid, m, stack, budget, async () => true)
  : await growThirdWave(shape, verifier.grid, m, stack, minDecoScale, Infinity, async () => true);
if (!trial) throw Error('No new strokes');
const checked = compact ? await verifier.check(trial) : await verifier.check(trial, initial, false, undefined, true);
if (typeof checked === 'string') throw Error(checked);
const result = checked.result;
console.log('Final', result.verification, result.coveredRatio, result.leakSamples, result.decorations.length);
const accepted = compact
  ? !result.spillSamples &&
    result.leakSamples <= initial.result.leakSamples &&
    result.largestLeakArea <= initial.result.largestLeakArea &&
    result.decorations.length === budget
  : noExtraArtifacts(initial.result, result) && improvesWhite(result, initial.result, maxLeakRatio);
if (
  !accepted ||
  result.coveredRatio < 0.99 ||
  result.verification?.total !== initial.result.verification?.total ||
  result.decorations.some(d => d.code !== 'third_deco_45')
)
  throw Error('99% coverage gate failed');
if (process.argv[3]) {
  const { width, height } = verifier.grid;
  const report = buildBlackAreaFillDiagnostics({
    draft: req.draft,
    whiteCamp: req.whiteCamp,
    options: { ...input.options, precision: undefined },
    result,
    diagnostic: { width, height, cells: verifier.mask(checked) }
  });
  writeFileSync(process.argv[3], stringifyDiagnostics(report), { flag: 'wx' });
}
