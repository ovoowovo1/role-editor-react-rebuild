import fs from 'node:fs';
import type { Pose } from '../src/lib/conversion/black-fill-v2/types';
import { patchFit } from '../src/lib/conversion/black-fill-v2/patchFit';
import { out, read, tick } from './black6Catalog';
import { id, mode, unpack, metric, expired } from './black6Case';
import { grid2, grid3, fine, best, tag, setTag, inspect, type Item, score, select, record, repair } from './black6Quality';

function stack(k: string): Pose[] {
  return read(id + '-' + k)
    .decorations.map((p: any) => unpack([p.code, p.x, p.y, p.scaleX, p.scaleY, p.rotation]))
    .reverse();
}
const terminal = stack('B-legal');
const leaders: Item[] = [];
for (const source of ['T-diagnostic', 'X-diagnostic', 'BC-diagnostic', 'Z-diagnostic']) {
  if (!fs.existsSync(out + id + '-' + source + '.json') || expired()) continue;
  const original = stack(source);
  const finalists: Item[] = [];
  for (let k = 1; k <= 10; k++) {
    const tail = terminal.slice(-k);
    const trial = original.concat(tail);
    for (let j = 0; j < k; j++) {
      let gain = -Infinity,
        cut = 0;
      for (let i = 0; i < trial.length - k; i++) {
        const p = trial.filter((_, a) => a !== i);
        const m = metric(p, grid2),
          q = m.coveredRatio - 9 * m.leakRatio;
        if (q > gain) {
          cut = i;
          gain = q;
        }
      }
      trial.splice(cut, 1);
    }
    const proposals = [trial, original.slice(0, -k).concat(tail)];
    for (const v of proposals) {
      const m = metric(v, grid3);
      setTag(source + '-graft' + k);
      if (m.leakSamples <= 10) await inspect(v);
      finalists.push({ ...score(v, tag), score: m.coveredRatio - 0.001 * Math.max(0, m.leakSamples - 7) });
    }
  }
  for (const [j, r] of select(finalists, 3).entries()) {
    if (expired()) break;
    setTag(r.source + '-' + j);
    const s = await repair(r.s, fine, 32, tick, inspect, 837 + j, 3, 165);
    leaders.push(score(s, tag));
    record(leaders, 'graft');
  }
}
if (best && !expired()) {
  setTag('patch');
  await patchFit(stack(mode + '-legal'), fine, 32, tick, () => best, inspect, 9951, 4, 245);
}
record(leaders, 'final');
