import fs from 'node:fs';
import { fillCases } from '../src/test/blackFillFixtures';

import { place, composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure, validator } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import type { Pose, Material, Grid } from '../src/lib/conversion/black-fill-v2/types';
import { randomSource } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { dir, read, tick, input, legacy, catalog, code } from './black6Catalog';

const id = process.argv[2] as 'hat' | 'egg' | 'irregular';
const mode = process.argv[3] || 'BC',
  uid = id + '-' + mode;
const all = mode !== 'B';
const draft = fillCases[id],
  shape = analyzeShape(draft, 60)!;
const underlay = id === 'hat' ? parseRoleBytes(fs.readFileSync(dir + 'V5/Skydow-hat-V5.twrole')).role.decorations.slice(25) : [];
const req = { ...input, draft, underlay };
const validate = await validator(shape, req, tick);
const grid = makeGrid(shape.polygon, shape.dump, shape.extent / 78),
  g = grid;
const n = Math.ceil(grid.zone.length / 32);
const rng = randomSource(65117 + Number(process.argv[4] || 0));
const ranks = read('materials').filter((p: any) => p.black);
const ranked: Material[] = ranks.map((row: any) => catalog.find(m => code(m) === row.code)!);
const pick = <T>(l: T[], i: number) => l[i % l.length];
const primary = catalog.find(m => code(m) === code(legacy[0]))!;
const pool = all ? [...new Set([primary, ...ranked])] : legacy;
const fast = pool.filter(m => m.ratio < 0.85).sort((a, b) => a.ratio - b.ratio);
const key = (p: Pose) => [code(p.m), p.x, p.y, p.sx, p.sy, p.deg].join('/');
const pack = (p: Pose) => [code(p.m), p.x, p.y, p.sx, p.sy, p.deg];
const unpack = ([k, x, y, sx, sy, d]: any) => place(catalog.find(m => code(m) === k)!, { x, y }, sx, sy, (d * Math.PI) / 180, { x: 0, y: 0 });
const metric = (s: Pose[], q: Grid = g) => measure(composite(s, q), q, 32);
const timeLimit = Number(process.env.BLACK6_END || Date.now() + 30 * 60_000);
const expired = () => Date.now() > timeLimit;
export {
  id,
  mode,
  uid,
  all,
  draft,
  shape,
  underlay,
  req,
  validate,
  grid,
  g,
  n,
  rng,
  ranks,
  ranked,
  pick,
  primary,
  pool,
  fast,
  key,
  pack,
  unpack,
  metric,
  expired
};
