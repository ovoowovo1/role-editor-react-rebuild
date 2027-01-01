import fs from 'node:fs';
import { solveBlackFill, repairBlackFill } from '../src/lib/conversion/black-fill-v2/solver.ts';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { decodePngFile } from '../src/test/blackFillAudit.ts';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parts.find(p => p.code === 'skydow_deco_302');
const options = {
  preferredLayerCount: 40,
  maxLayerCount: 40,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99
};
const [version, id, series = 'v56'] = process.argv.slice(2);
if (!['v56', 'v57'].includes(series) || !['seed', 'v55', series].includes(version) || !Object.hasOwn(fillCases, id))
  throw Error('Invalid benchmark version or fixture');
const dir = 'reports/' + series + '/';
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
const req = { draft: fillCases[id], options, atlas, parts, underlay };
const write = (name, data) => fs.writeFileSync(dir + name + '.json', JSON.stringify(data));
const stats = {};
const screening = {},
  events = [];
let best, first;
if (version === 'seed') {
  const start = performance.now();
  await solveBlackFill(req, {
    stop: () => performance.now() - start >= 75000,
    onProgress: p => {
      const t = performance.now() - start;
      if (p.best && t <= 75000) {
        best = p.best;
        first ??= Math.round(t);
      }
    }
  });
  if (!best) throw Error('no seed');
  write('seed-' + id, { first, best });
} else {
  ({ first, best } = JSON.parse(fs.readFileSync(dir + 'seed-' + id + '.json')));
  const times = [90, 300, 900];
  const start = performance.now(),
    elapsed = () => 75000 + performance.now() - start;
  let checked = false;
  function flush() {
    while (times.length && elapsed() >= times[0] * 1000) {
      const time = times.shift();
      if (!checked || best.decorations.length > 40 || best.spillSamples) throw Error('invalid seed or result ' + id);
      write([version, id, time].join('-'), { version, id, time, first, best, stats, screening, events });
      console.log(version, id, time, best.coveredRatio);
    }
  }
  await repairBlackFill(req, best.decorations, {
    repairRounds: Infinity,
    neighborhood:
      version === series
        ? {
            guarded: series === 'v57',
            onScreen: reason => {
              screening[reason] = (screening[reason] ?? 0) + 1;
            },
            onTrial: e => {
              flush();
              events.push({ ...e, ms: Math.round(elapsed()) });
              const key = e.size + '-' + (e.middle ? 'middle' : 'other');
              const row = (stats[key] ??= { trials: 0, wins: 0, gain: 0 });
              row.trials++;
              if (e.accepted) {
                row.wins++;
                row.gain += e.gain;
              }
            }
          }
        : undefined,
    stop: () => {
      flush();
      return !times.length;
    },
    onProgress: p => {
      flush();
      if (!p.best) return;
      if (!checked) {
        for (const k of ['coveredRatio', 'spillSamples', 'leakSamples', 'exposedSamples', 'visibleColorSamples'])
          if (p.best[k] !== best[k]) throw Error('seed mismatch ' + id + ' ' + k);
        checked = true;
      }
      best = p.best;
    }
  });
  flush();
  if (times.length) throw Error('unexpected early exit ' + version + id);
}
