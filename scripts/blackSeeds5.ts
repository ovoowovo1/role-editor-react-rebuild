import { solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { decodePngFile } from '../src/test/blackFillAudit';
import { outline } from '../src/test/blackFillFixtures';
import fs from 'node:fs';
const atlas = decodePngFile('public/assets/gaf/decorations.png'),
  parts = filterPartOptionsByCamp('deco', 'skydow');
const options = {
  preferredLayerCount: 25,
  maxLayerCount: 25,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99,
  passes: 1
};
const family = Number(process.argv[2]);
const points = Array.from({ length: [6, 32, 8, 16, 5, 12, 10, 14, 18, 22, 24, 20, 26, 28, 30, 34, 36, 38][family] }, (_, i) => i);
const poly = points.map(i => {
  const a = (i * 2 * Math.PI) / points.length,
    r =
      family >= 6
        ? 1 + (0.08 + 0.037 * (family % 5)) * Math.cos(a * (2 + (family % 5))) + 0.044 * Math.sin(a * 3 + 0.1 * family)
        : family === 3
          ? 1 + 0.26 * Math.cos(a * 3)
          : family === 5
            ? 1 + 0.16 * Math.cos(a * 4)
            : 1;
  return [(family >= 6 ? 12 + (family % 6) : 15) * r * Math.cos(a), r * (family >= 6 ? 7 + (family % 8) : 10 + family) * Math.sin(a)];
});
const draft = {
  target: outline(poly),
  dump: outline(
    [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2]
    ],
    'd'
  ),
  activeZone: 'target' as const
};
const start = performance.now();
const result = await solveBlackFill({ draft, atlas, parts, options }, { stop: () => family >= 6 && performance.now() - start > 175000 });
if (!result) throw Error('No seed');
console.log(family, result.coveredRatio, result.decorations.length);
fs.writeFileSync('reports/black-fill-visuals/V5-data/seed' + family + '.json', JSON.stringify({ draft, result }));
