import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';
import { patchFit } from '../src/lib/conversion/black-fill-v2/patchFit';
import { save, read, tick } from './black6Catalog';
import { id, mode, uid, shape, pack, unpack, expired } from './black6Case';
import { middle, fine, best, setTag, inspect, type Item, score, select, record } from './black6Quality';

const original = read(uid + '-search');
const originalItems: Item[] = original.archive.map((r: any) => score(r.poses.map(unpack), r.source));
if (mode === 'BC') {
  const c = read(id + '-C');
  const p = c.decorations.map((d: any) => unpack([d.code, d.x, d.y, d.scaleX, d.scaleY, d.rotation])).reverse();
  if (p.length === 25) originalItems.push(score(p, 'C'));
}
setTag('raw');
for (const item of select(originalItems, 20)) await inspect(item.s);
record(originalItems, 'raw');
const coarse: Item[] = [];
for (const [i, row] of select(originalItems, 14).entries()) {
  if (expired()) break;
  setTag('coarse-' + i);
  const seed = 574 + 149 * i;
  const aligned = await contourFit(row.s, shape, 32, tick, inspect, 2, 32, seed);
  const adjusted = await contourFit(aligned, middle, 32, tick, inspect, 2, 55, seed + 2);
  coarse.push(score(adjusted, row.source));
  if (i % 4 === 3)
    save(
      uid + '-partial',
      coarse.map(({ s, ...v }) => ({ ...v, poses: s.map(pack) }))
    );
}
record(coarse, 'coarse');
const polished: Item[] = [];
for (const [i, row] of select(coarse, 7).entries()) {
  if (expired()) break;
  setTag('fine-' + i);
  const adjusted = await contourFit(row.s, fine, 32, tick, inspect, 2, 105, 173 + i * 97);
  polished.push(score(adjusted, row.source));
}
record(polished, 'polished');
if (best && mode !== 'B' && !expired()) {
  setTag('patch');
  const s = best.decorations.map((d: any) => unpack([d.code, d.x, d.y, d.scaleX, d.scaleY, d.rotation])).reverse();
  await patchFit(s, fine, 32, tick, () => best, inspect, 113, 3, 125);
}
record(polished, 'final');
