import type { Pose } from '../src/lib/conversion/black-fill-v2/types';
import { closingBases } from '../src/lib/conversion/black-fill-v2/layoutGenerator';
import { contract } from '../src/lib/conversion/black-fill-v2/occlusionPlanner';
import { time, save, code } from './black6Catalog';
import { id, shape, validate, ranked, pack, metric } from './black6Case';

const results = [];
for (const m of ranked) {
  const bases = closingBases(shape, m, 0).slice(0, 12);
  let shortest = 26,
    solution: Pose[] = [];
  for (const p of bases) {
    const chain = contract(p, shape);
    for (let k = 1; k <= chain.length && k < shortest; k++) {
      const stack = chain.slice(0, k);
      if (metric(stack).leakSamples) continue;
      const a = await validate(stack);
      if (!a || a.result.leakSamples) continue;
      shortest = k;
      solution = stack;
      break;
    }
  }
  results.push({ code: code(m), tested: bases.length, shortest: solution.length || null, poses: solution.map(pack) });
}
save(id + '-closure', { seconds: time(), results });
console.log(id, time(), results.filter(v => v.shortest).length);
