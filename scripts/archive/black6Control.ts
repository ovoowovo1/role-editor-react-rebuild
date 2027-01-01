import fs from 'node:fs';
import { fillCases } from '../src/test/blackFillFixtures';

import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { time, dir, save, read, input, legacy, catalog, code } from './black6Catalog';

import { build } from 'esbuild';
const id = process.argv[2] as 'hat' | 'egg' | 'irregular',
  mode = process.argv[3];
const rank = read('materials')
  .filter((p: any) => p.black)
  .map((p: any) => p.code);
// Standalone benchmark: the only changed solver input is the material pool.
const entry = 'src/lib/conversion/black-fill-v2/solver.ts';
const src = fs.readFileSync(entry, 'utf8').replace('const pool=await materials(request,tick);', 'const pool=request.benchmarkPool;');
if (!src.includes('request.benchmarkPool;')) throw Error('No pool');
const buildResult = await build({
  stdin: { contents: src, loader: 'ts', resolveDir: process.cwd() + '/src/lib/conversion/black-fill-v2' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node'
});
const { solveBlackFill } = await import('data:text/javascript;base64,' + Buffer.from(buildResult.outputFiles[0].contents).toString('base64'));
const promoted = rank.map((k: string) => catalog.find(m => code(m) === k));
const benchmarkPool = mode === 'C' ? [...new Set([catalog.find(m => code(m) === code(legacy[0])), ...promoted])] : legacy;
const underlay = id === 'hat' ? parseRoleBytes(fs.readFileSync(dir + 'V5/Skydow-hat-V5.twrole')).role.decorations.slice(25) : [];
const r = await solveBlackFill({ ...input, draft: fillCases[id], underlay, benchmarkPool }, { stop: () => time() > 320 });
if (!r) throw Error('no result');
console.log(mode, id, r.coveredRatio, r.leakSamples, r.exposedSamples, time());
save(id + '-' + mode, { ...r, seconds: time() });
