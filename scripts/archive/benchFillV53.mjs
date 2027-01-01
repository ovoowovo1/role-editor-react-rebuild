import fs from 'node:fs';
import { solveBlackFill, repairBlackFill } from '../src/lib/conversion/black-fill-v2/solver.ts';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { decodePngFile } from '../src/test/blackFillAudit.ts';

const ids = process.argv.slice(2);
const targets = ids.length ? ids : ['hat', 'egg', 'irregular', 'ribbon', 'concave', 'contrast'];
const dir = 'reports/v53/';
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parts.find(p => p.code === 'skydow_deco_302');
const options = {
  preferredLayerCount: 40,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99
};

fs.mkdirSync(dir, { recursive: true });

for (const id of targets) {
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
  const start = performance.now();
  let first;
  let best = null;
  const req = { draft: fillCases[id], parts, atlas, underlay, options };
  const searchResult = await solveBlackFill(req, {
    stop: () => performance.now() - start >= 75000,
    onProgress: p => {
      const ms = performance.now() - start;
      if (p.best && ms <= 75000) {
        first ??= Math.round(ms);
        best = p.best;
      }
    }
  });
  best = searchResult ?? best;
  if (best && (best.leakSamples > 0 || (best.visibleColorSamples ?? 0) > 0 || best.exposedSamples > 0)) {
    const repaired = await repairBlackFill(req, best.decorations, {
      stop: () => performance.now() - start >= 90000
    });
    if (
      repaired &&
      repaired.coveredRatio >= best.coveredRatio &&
      (repaired.visibleColorSamples ?? repaired.leakSamples) <= (best.visibleColorSamples ?? best.leakSamples) &&
      repaired.leakSamples <= best.leakSamples &&
      repaired.exposedSamples <= best.exposedSamples
    ) {
      best = repaired;
    }
  }
  if (!best) throw Error(`Missing result for ${id}`);
  fs.writeFileSync(`${dir}v53-${id}-90.json`, JSON.stringify({ version: 'v53', id, time: 90, first, best }));
  console.log(
    '[V53]',
    id,
    `first=${first}ms`,
    `layers=${best.decorations.length}`,
    `cov=${(best.coveredRatio * 100).toFixed(2)}%`,
    `visible=${best.visibleColorSamples ?? 0}`,
    `exposed=${best.exposedSamples}`,
    `lines=${best.lineLength ?? 0}`
  );
}
