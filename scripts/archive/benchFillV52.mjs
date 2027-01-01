import { solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver.ts';
import fs from 'node:fs';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { decodePngFile } from '../src/test/blackFillAudit.ts';
const [version, id, count, seconds = '180'] = process.argv.slice(2);
const dir = 'reports/v52/';
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parts.find(p => p.code === 'skydow_deco_302');
const underlay =
  id === 'hat'
    ? parseRoleBytes(fs.readFileSync('reports/black-fill-visuals/V5/Skydow-hat-V5.twrole')).role.decorations.slice(25)
    : id === 'contrast'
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
const options = {
  preferredLayerCount: +count,
  maxLayerCount: count === '25' ? 25 : undefined,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99
};

fs.mkdirSync(dir, { recursive: true });
const start = performance.now();
let first, best, early;
await solveBlackFill(
  { draft: fillCases[id], parts, atlas, underlay, options },
  {
    experimentalLines: version === 'v52',
    stop: () => performance.now() - start >= 300000,
    onProgress: p => {
      const ms = performance.now() - start;
      if (p.best && ms <= 300000) {
        first ??= Math.round(ms);
        best = p.best;
        if (ms <= 90000) early = best;
      }
      if (ms > 90000 && early) {
        save(90, early);
        early = null;
      }
    }
  }
);
if (early) save(90, early);
save(300, best);
function save(time, result) {
  if (!result) throw Error('Missing result');
  fs.writeFileSync(dir + [version, id, time].join('-') + '.json', JSON.stringify({ version, id, time, first, best: result }));
  console.log(version, id, time, result.coveredRatio, result.lineLength);
}
