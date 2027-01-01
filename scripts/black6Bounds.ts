import { time, save, read } from './black6Catalog';
import { id, mode, uid, g, unpack } from './black6Case';
import { stamps, freq, blackFreq, add, dual } from './black6Masks';

const record = read(uid + '-poses100000');
const stages = [];
for (const target of [20000, 50000, 100000]) {
  for (let i = stamps.length; i < target; i++) add(unpack(record.candidates[i]), target);
  if (stamps.length !== target) throw Error('Round trip pose drift ' + stamps.length);
  const support = dual('support'),
    black = dual('black');
  stages.push({ target, support, black, time: time() });
  save(uid + '-bounds', stages);
  console.log(id, mode, stages.at(-1));
}
save(uid + '-heat', { width: g.width, height: g.height, zone: [...g.zone], support: [...freq], black: [...blackFreq] });
