/** node --import tsx scripts/blackGraphGradient.ts <reference.twrole> prepare|audit */
import fs from 'node:fs';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { fillCases } from '../src/test/blackFillFixtures';
import { decodePngFile } from '../src/test/blackFillAudit';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { place, contained } from '../src/lib/conversion/black-fill-v2/compositor';
import { validator } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import type { BlackFillV2Result } from '../src/lib/conversion/black-fill-v2/types';
const dir = 'reports/black-fill-visuals/';
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parseRoleBytes(fs.readFileSync(process.argv[2])).role.decorations.at(-1)!;
const options = {
  preferredLayerCount: 25,
  maxLayerCount: 25,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99,
  passes: 1
};
const tick = () => undefined;
const pool = await materials({ draft: fillCases.hat, atlas, parts, options }, tick);
const sprites = Object.fromEntries(
  pool.map(({ part, width, height, rgba, originX, originY }) => [part.code, { width, height, originX, originY, rgba: [...rgba] }])
);
const read = (name: string) => JSON.parse(fs.readFileSync(dir + name + '.json', 'utf8'));
const cases: Record<string, unknown> = {};
const audit = process.argv[3] === 'audit',
  results = audit ? read('gradient-output') : null;
for (const id of ['hat', 'egg', 'ribbon', 'concave', 'irregular'] as const) {
  const draft = fillCases[id],
    shape = analyzeShape(draft, 60)!;
  const grid = makeGrid(shape.polygon, shape.dump, shape.extent / 175);
  const validate = await validator(shape, { parts, atlas, options, draft, underlay: id === 'hat' ? [base] : [] }, tick);
  for (const mode of ['v4-v31', 'v4-graph', 'v4-ml', 'v4-joint']) {
    const key = id + '-' + mode;
    const input: BlackFillV2Result = read(key);
    cases[key] = { grid: { ...grid, zone: [...grid.zone] }, layers: input.decorations };
    if (!audit) continue;
    let best = input;
    for (const frame of results[key].history) {
      const stack = input.decorations
        .map((d, i) => {
          const [x, y, sx, sy, a] = frame[i],
            m = pool.find(p => p.part.code === d.code)!;
          const lerp = (u: number, v: number, f: number) => u + (v - u) * f;
          for (const f of [1, 0.75, 0.5, 0.25, 0.125, 0]) {
            const q = place(
              m,
              { x: lerp(d.x, x, f), y: lerp(d.y, y, f) },
              lerp(d.scaleX, sx, f),
              lerp(d.scaleY, sy, f),
              lerp((d.rotation * Math.PI) / 180, a, f),
              { x: 0, y: 0 }
            );
            if (contained(q, shape)) return q;
          }
          throw Error('Invalid input pose');
        })
        .reverse();
      const v = await validate(stack);
      if (!v) continue;
      const r = v.result;
      if (
        r.coveredRatio > best.coveredRatio &&
        r.leakSamples <= input.leakSamples &&
        r.backgroundLoss <= input.backgroundLoss &&
        r.exposedSamples <= input.exposedSamples &&
        r.largestLeakArea <= input.largestLeakArea
      )
        best = r;
    }
    console.log(key, input.coveredRatio, best.coveredRatio, best.leakSamples);
    fs.writeFileSync(dir + key + '-cuda.json', JSON.stringify(best));
  }
}
if (!audit) fs.writeFileSync(dir + 'gradient-input.json', JSON.stringify({ sprites, cases }));
