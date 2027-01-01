import fs from 'node:fs';
import { patchFit } from '../src/lib/conversion/black-fill-v2/patchFit';
import { out, read, tick } from './black6Catalog';
import { id, unpack, expired } from './black6Case';
import { fine, best, setTag, inspect, type Item, score, record, repair } from './black6Quality';

const starts: Item[] = [];
for (const source of ['B', 'BC', 'T', 'Z', 'S', 'U']) {
  const name = id + '-' + source + '-legal';
  if (!fs.existsSync(out + name + '.json')) continue;
  const v = read(name);
  const s = v.decorations.map((p: any) => unpack([p.code, p.x, p.y, p.scaleX, p.scaleY, p.rotation])).reverse();
  starts.push(score(s, source));
  setTag(source);
  await inspect(s);
}
for (let i = 0; i < 4 && best && !expired(); i++) {
  setTag('continuation-' + i);
  const s = best.decorations.map((p: any) => unpack([p.code, p.x, p.y, p.scaleX, p.scaleY, p.rotation])).reverse();
  const t = await repair(s, fine, 32, tick, inspect, 3241 + i, 2, 220);
  await patchFit(t, fine, 32, tick, () => best, inspect, 8480 + i, 3, 220);
  record(starts, 'polish');
}
record(starts, 'final');
