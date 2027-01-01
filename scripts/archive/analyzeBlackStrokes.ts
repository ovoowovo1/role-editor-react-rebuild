/** node --import tsx scripts/analyzeBlackStrokes.ts <dataset> > report.json */
import fs from 'node:fs';
import path from 'node:path';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { decodePngFile } from '../src/test/blackFillAudit';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { place, composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { fillCases } from '../src/test/blackFillFixtures';
import type { Pose } from '../src/lib/conversion/black-fill-v2/types';

const root = process.argv[2];
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const pool = (
  await Promise.all(
    ['skydow', 'third', 'royal'].map(camp =>
      materials(
        {
          atlas,
          parts: filterPartOptionsByCamp('deco', camp),
          draft: fillCases.hat,
          options: { blackThreshold: 32, preferredLayerCount: 25, targetCoverage: 0.99, positionRange: 60 }
        },
        () => undefined
      )
    )
  )
).flat();
const byCode = new Map(pool.map(m => [m.part.code, m]));
type Layer = { c: string; x: number; y: number; sx: number; sy: number; r: number };
const priority = 'skydow_deco_304';
const roles: Layer[][] = [];
let scanned = 0;
for (const row of read('manifest.json').samples)
  if (row.split === 'train') {
    scanned++;
    const layers: Layer[] = read(row.label).data.cr.deco;
    if (layers.some(d => byCode.has(d.c))) roles.push(layers);
  }
const repeated = (layers: Layer[]) => layers.filter(d => d.c === priority).length >= 5;
roles.sort((a, b) => Number(repeated(b)) - Number(repeated(a)));
const hat = analyzeShape(fillCases.hat, 60)!;
const grid = makeGrid(hat.polygon, hat.dump, 0.5);
const scale = (p: Pose) => Math.sqrt(Math.abs(p.sx * p.sy) * p.m.area);
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const samples: { advance: number; turn: number; scale: number; overlap: number; direction: number; ending: number }[] = [];
let excluded = 0,
  chains = 0,
  accepted = 0,
  priorityAccepted = 0;
const used = new Set<string>();
for (const layers of roles) {
  // Conservative holdout. Reject the entire base family and any cluster
  // concentrated inside the evaluation footprint, even without its base.
  const inside = layers.filter(
    d => byCode.has(d.c) && d.x >= grid.x - 2 && d.y >= grid.y - 2 && d.x < grid.x + grid.width * grid.step + 2 && d.y < grid.y + grid.height * grid.step + 2
  );
  if (layers.some(d => d.c === 'skydow_xmas_deco_03') || (inside.length >= 10 && layers.some(d => d.c.startsWith('skydow_')))) {
    excluded++;
    continue;
  }
  const key = JSON.stringify(layers.map(d => [d.c, d.x, d.y, d.sx, d.sy, d.r]));
  if (used.has(key)) continue;
  used.add(key);
  let chain: typeof samples = [],
    found = false;
  function finish() {
    if (chain.length >= 2) {
      chain.at(-1)!.ending = 1;
      samples.push(...chain);
      chains++;
      found = true;
    }
    chain = [];
  }
  let last: Pose | undefined;
  for (const d of layers) {
    const m = byCode.get(d.c);
    const p = m && place(m, d, d.sx, d.sy, d.r, { x: 0, y: 0 });
    const q = last;
    last = p;
    if (!q || !p || !scale(q) || !scale(p)) {
      finish();
      continue;
    }
    const dx = p.x - q.x,
      dy = p.y - q.y,
      advance = Math.hypot(dx, dy) / scale(q);
    if (advance > 2 || advance < 0.015) {
      finish();
      continue;
    }
    const step = scale(q) / 32;
    const local = { ...grid, width: 96, height: 96, step, x: q.x - 48 * step, y: q.y - 48 * step };
    const a = composite([q], local),
      b = composite([p], local),
      pair = composite([q, p], local);
    let overlap = 0,
      area = 0,
      debts = 0,
      sealed = 0,
      black = 0;
    for (let j = 0; j < a.length; j += 4) {
      if (a[j + 3] < 160) continue;
      area++;
      if (b[j + 3] >= 160) overlap++;
      const tint = Math.max(a[j], a[j + 1], a[j + 2]) > 48;
      if (tint) debts++;
      if (pair[j + 3] >= 245 && Math.max(pair[j], pair[j + 1], pair[j + 2]) <= 32) {
        black++;
        if (tint) sealed++;
      }
    }
    if (debts < 3 || sealed < 0.6 * debts || black < 0.65 * area || overlap < 0.15 * area || overlap > 0.98 * area) {
      finish();
      continue;
    }
    const angle = Math.atan2(dy, dx) - (q.deg * Math.PI) / 180;
    chain.push({
      advance,
      turn: Math.abs(((p.deg - q.deg + 540) % 360) - 180),
      scale: scale(p) / scale(q),
      overlap: overlap / area,
      direction: Math.atan2(Math.sin(angle), Math.cos(angle)),
      ending: 0
    });
  }
  finish();
  if (found) {
    accepted++;
    if (repeated(layers)) priorityAccepted++;
  }
}
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(samples));
const summary = (items: typeof samples) =>
  Object.fromEntries((['advance', 'turn', 'scale', 'overlap', 'direction'] as const).map(k => [k, median(items.map(x => x[k]))]));
console.log(
  JSON.stringify(
    {
      scanned,
      priority: roles.filter(repeated).length,
      roles: roles.length,
      excluded,
      accepted,
      priorityAccepted,
      chains,
      pairs: samples.length,
      median: summary(samples),
      terminal: summary(samples.filter(s => s.ending))
    },
    null,
    2
  )
);
