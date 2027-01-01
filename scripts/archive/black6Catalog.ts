import fs from 'node:fs';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile } from '../src/test/blackFillAudit';
import { materials, describe, fitContraction } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import type { Material } from '../src/lib/conversion/black-fill-v2/types';

const start = Date.now(),
  time = () => +((Date.now() - start) / 1000).toFixed(2);
const dir = 'reports/black-fill-visuals/',
  out = dir + 'V6-data/';
fs.mkdirSync(out, { recursive: true });
const save = (name: string, x: any) => fs.writeFileSync(out + name + '.json', JSON.stringify(x));
const read = (name: string) => JSON.parse(fs.readFileSync(out + name + '.json', 'utf8'));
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
const tick = () => undefined;
const input = { parts, atlas, options, draft: fillCases.hat };
const legacy = await materials(input, tick);
const catalog = parts.map(p => describe(p, input, 1)).filter((m): m is Material => !!m);
for (const m of catalog) fitContraction(m, 32);
const code = (m: Material) => m.part.code;
export { time, dir, out, save, read, atlas, parts, options, tick, input, legacy, catalog, code };
