// Bundle the pre-change and current solvers as reports/default-v5/{before,after}.mjs with esbuild (Node ESM).
import fs from 'node:fs';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { decodePngFile } from '../src/test/blackFillAudit.ts';
const [version, id, count, seconds = '180'] = process.argv.slice(2);
const dir = 'reports/default-v5/';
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
if (version === 'preview') {
  const times = { before: [], after: [] };
  const methods = await Promise.all(['before', 'after'].map(v => import('../' + dir + v + '.mjs')));
  let reference;
  for (let run = 0; run < 6; run++)
    for (const i of run % 2 ? [1, 0] : [0, 1]) {
      let ready = false;
      const t = performance.now();
      const r = await methods[i].solveBlackFill(
        { draft: fillCases[id], parts, atlas, underlay, options },
        {
          stop: () => ready,
          onProgress: p => {
            if (!p.best || ready) return;
            if (run > 0) times[i ? 'after' : 'before'].push(+(performance.now() - t).toFixed(1));
            ready = true;
          }
        }
      );
      if (!r) throw Error('missing preview');
      const key = JSON.stringify(r.decorations.map(d => [d.code, d.x, d.y, d.scaleX, d.scaleY, d.rotation]));
      reference ??= key;
      if (key !== reference) throw Error('first layout mismatch');
    }
  fs.writeFileSync(dir + 'preview-' + id + '-' + count + '.json', JSON.stringify(times));
} else {
  const { solveBlackFill } = await import('../' + dir + version + '.mjs');
  const start = performance.now(),
    deadline = 1000 * Number(seconds),
    phases = {};
  let first = null,
    best,
    initial;
  const result = await solveBlackFill(
    { draft: fillCases[id], parts, atlas, underlay, options },
    {
      stop: () => performance.now() - start >= deadline,
      onProgress: p => {
        const ms = performance.now() - start;
        if (ms > deadline) return;
        phases[p.phase] ??= Math.round(ms);
        if (p.best) {
          first ??= Math.round(ms);
          initial ??= p.best.coveredRatio;
          best = p.best;
        }
      }
    }
  );
  if (!best || !result) throw Error('No preview ' + id);
  const summary = { version, id, count: +count, seconds: +seconds, first, initial, phases, best };
  fs.writeFileSync(dir + [version, id, count].join('-') + '.json', JSON.stringify(summary));
  console.log(version, id, count, first, best.coveredRatio, phases.patch);
}
