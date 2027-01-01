import fs from 'node:fs';
import { decoToPose } from './v7/editorBridge.mjs';
import { composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure, noExtraArtifacts, MAX_LEAK, MAX_PATCH } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { LineHistory } from '../src/lib/conversion/black-fill-v2/lineRepair';
export async function recover(c, stack, pool) {
  const history = new LineHistory(),
    base = await c.validate(stack);
  history.publish(base);
  const results = [],
    counts = {},
    drops = {};
  async function classify(s) {
    const v = await c.validate(s);
    if (!v) {
      const m = measure(composite(s, c.fine), c.fine, 32);
      return m.spillSamples ? 'spill' : m.leakRatio > MAX_LEAK ? 'ratio' : m.largestLeakArea >= MAX_PATCH ? 'patch' : 'invalid';
    }
    const a = base.result,
      b = v.result;
    if (
      !history.allows(v) ||
      !noExtraArtifacts(a, b) ||
      b.visibleColorSamples > a.visibleColorSamples ||
      b.lineLength > a.lineLength + 1e-6 ||
      b.lineCount > a.lineCount
    )
      return 'artifacts';
    return b.coveredRatio > a.coveredRatio ? 'gain' : 'flat';
  }
  for (const { d } of pool) {
    const p = decoToPose(d, c),
      status = await classify([p, ...stack]);
    counts[status] = (counts[status] || 0) + 1;
    const removed = [];
    if (status === 'gain')
      for (let j = 0; j < stack.length; j++) {
        const reason = await classify([p, ...stack.filter((_, k) => k !== j)]);
        removed.push(reason);
        drops[reason] = (drops[reason] || 0) + 1;
      }
    results.push({ d, status, removed });
  }
  fs.mkdirSync('reports/v9', { recursive: true });
  fs.writeFileSync('reports/v9/' + c.caseId + '-probe.json', JSON.stringify({ counts, drops, results }));
  console.log(c.caseId, counts, drops);
}
