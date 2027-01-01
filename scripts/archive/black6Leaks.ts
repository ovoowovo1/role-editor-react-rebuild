import fs from 'node:fs';
import { composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { out, read } from './black6Catalog';
import { id, shape, unpack } from './black6Case';

for (const mode of ['B', 'BC', 'X', 'Y', 'Z']) {
  const name = id + '-' + mode + '-diagnostic';
  if (!fs.existsSync(out + name + '.json')) continue;
  const a = read(name);
  const s = a.decorations
    .slice()
    .reverse()
    .map((d: any) => unpack([d.code, d.x, d.y, d.scaleX, d.scaleY, d.rotation]));
  const grid = makeGrid(shape.polygon, shape.dump, 1 / 12),
    px = composite(s, grid),
    mask = new Uint8Array(grid.zone.length);
  measure(px, grid, 32, mask);
  const points = Array.from(mask.keys()).filter(i => mask[i] & 4);
  const bins: Record<string, number> = {};
  for (const i of points) {
    const x = grid.x + ((i % grid.width) + 0.5) * grid.step,
      y = grid.y + (Math.floor(i / grid.width) + 0.5) * grid.step;
    const key = [Math.round(x), Math.round(y)].join();
    bins[key] = (bins[key] || 0) + 1;
  }
  console.log(
    mode,
    (a.coveredRatio * 100).toFixed(3),
    a.leakSamples,
    a.exposedSamples,
    Object.entries(bins)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
  );
}
console.log(shape.focus, shape.radius);
