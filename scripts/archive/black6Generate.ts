import { place, contained } from '../src/lib/conversion/black-fill-v2/compositor';
import type { Pose } from '../src/lib/conversion/black-fill-v2/types';
import { layoutDictionary, closingBases, transformed } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { contract } from '../src/lib/conversion/black-fill-v2/occlusionPlanner';
import { rimGaps, rimPoses } from '../src/lib/conversion/black-fill-v2/rimSearch';
import { time, save, tick, code } from './black6Catalog';
import { id, mode, uid, shape, validate, rng, pick, primary, pool, fast, pack, metric, expired } from './black6Case';
import { stamps, add } from './black6Masks';

const roots: Pose[][] = [];
const gaps = rimGaps([], shape, 32);
const sources: Record<string, number> = {};
function insert(src: string, poses: Pose[], limit: number) {
  const old = stamps.length;
  for (const p of poses) add(p, limit);
  sources[src] = (sources[src] || 0) + stamps.length - old;
}
for (const m of fast.slice(0, 8)) {
  const bases = closingBases(shape, m, 0);
  let added = 0;
  for (const p of bases.slice(0, 28)) {
    const chain = contract(p, shape);
    if (chain.length >= 24) continue;
    insert('seal', chain, 20000);
    if (added < 4 && metric(chain).leakSamples === 0) {
      const valid = await validate(chain);
      if (valid && valid.result.leakSamples === 0) {
        roots.push(chain);
        added++;
      }
    }
  }
}
for (const m of fast.slice(0, 5)) {
  for (let i = 0; i < 4; i++) {
    const p = place(m, shape.focus, shape.radius / m.width, shape.radius / m.height, (i * Math.PI) / 2);
    if (contained(p, shape) && !metric([p]).leakSamples) {
      roots.push([p]);
      add(p, 20000);
    }
  }
}
let pass = 0;
async function expand(limit: number) {
  while (stamps.length < limit && !expired()) {
    const m = pick(fast, pass);
    const local = [pass % 3 ? primary : m, ...pool.slice(0, 8), ...Array.from({ length: 9 }, (_, i) => pick(pool, pass * 9 + i))];
    insert(
      'seal',
      closingBases(shape, m, pass * 0.067).flatMap(q => [q, transformed(q, 0, 0, 0, 0.3 + 0.7 * rng())]),
      limit
    );
    const extra: Pose[] = [];
    for (let i = 0; i < 1000; i++) {
      const r = pick(roots, Math.floor(rng() * roots.length)),
        p = r[Math.floor(rng() * r.length)];
      const size = Math.sqrt(p.m.area * Math.abs(p.sx * p.sy));
      extra.push(transformed(p, (rng() - 0.5) * size * 0.52, (rng() - 0.5) * size * 0.5, (rng() - 0.5) * 0.75, 0.95 + rng() * 0.63));
    }
    insert('mixed', extra, limit);
    insert('rim', rimPoses(shape, gaps, local, pass * 29 + 7031, 7000), limit);
    insert('global', await layoutDictionary(shape, local, pass + 1, tick), limit);
    pass++;
  }
}
for (const target of [20000, 50000, 100000]) {
  await expand(target);
  const counts = new Set(stamps.map(s => code(s.p.m)));
  console.log(id, mode, target, roots.length, counts.size, time(), sources);
  save(uid + '-poses' + target, {
    candidates: stamps.map(s => pack(s.p)),
    roots: roots.map(r => r.map(pack)),
    time: time(),
    sources,
    materials: counts.size
  });
  if (expired()) break;
}
