import fs from 'node:fs';
import { patchFit } from '../src/lib/conversion/black-fill-v2/patchFit';
import { out, read, tick } from './black6Catalog';
import { id, mode, unpack, expired } from './black6Case';
import { fine, best, tag, setTag, inspect, type Item, score, select, record, repair } from './black6Quality';

const candidates: Item[] = [];
for (const variant of mode === 'W' ? ['U'] : mode === 'T' ? ['S', 'Z', 'X', 'B', 'BC', 'Y'] : ['B', 'BC', 'X']) {
  for (const suffix of ['legal', 'diagnostic', 'close', 'graft', 'exchange', 'polished', 'coarse']) {
    const k = id + '-' + variant + '-' + suffix;
    if (!fs.existsSync(out + k + '.json')) continue;
    const v = read(k);
    if (Array.isArray(v)) {
      for (const t of v.slice(0, 6)) candidates.push(score(t.poses.map(unpack), variant + '-' + t.source));
    } else candidates.push(score(v.decorations.map((p: any) => unpack([p.code, p.x, p.y, p.scaleX, p.scaleY, p.rotation])).reverse(), variant + '-' + suffix));
  }
}
const leaders: Item[] = [];
const picks = select(candidates, mode === 'T' ? 6 : 10);
for (const [i, row] of picks.entries()) {
  if (expired()) break;
  setTag(row.source + '-fix' + i);
  await inspect(row.s);
  const s = await repair(row.s, fine, 32, tick, inspect, (mode === 'T' ? 9741 : 5714) + i * 93, 3, mode === 'W' ? 245 : mode === 'T' ? 175 : 95);
  leaders.push(score(s, tag));
  if (i % 2 === 1) record(leaders, 'repair');
}
if (best && !expired()) {
  setTag('patch');
  const s = best.decorations.map((d: any) => unpack([d.code, d.x, d.y, d.scaleX, d.scaleY, d.rotation])).reverse();
  await patchFit(s, fine, 32, tick, () => best, inspect, 3981, 4, 243);
}
record(leaders, 'final');
