import fs from 'node:fs';
import assert from 'node:assert/strict';
import { getCaseCtx, decoToPose, roundDeco, evaluateOne } from './v7/editorBridge.mjs';
import { composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { noExtraArtifacts, lossless } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { LineHistory } from '../src/lib/conversion/black-fill-v2/lineRepair';
const compare = process.argv.includes('--compare9');
const dir = compare ? 'reports/v9/' : 'reports/v8/',
  read = f => JSON.parse(fs.readFileSync(f + '.json'));
const rows = [];
for (const id of ['hat', 'ribbon', 'contrast']) {
  const c = await getCaseCtx(id),
    g = c.fine;
  const seed = read('reports/v7/runs/v55-' + id + '-15m');
  for (const route of compare ? ['v55', 'v8', 'v9'] : ['v55', 'v8']) {
    const history = new LineHistory();
    let prev;
    for (const t of process.argv.includes('--early') ? [0, 90] : [0, 90, 300]) {
      const name = id + '-' + route + '-' + t;
      const r = t ? read(dir + name) : seed;
      const e = evaluateOne(c, r.decorations);
      assert(e.legal);
      const stack = r.decorations.map(d => decoToPose(roundDeco(d), c)).reverse();
      const v = await c.validate(stack);
      assert(v && history.allows(v));
      history.publish(v);
      const b = v.result;
      for (const k of ['coveredRatio', 'spillSamples', 'leakSamples', 'exposedSamples', 'visibleColorSamples', 'lineLength', 'lineCount']) {
        assert.equal(b[k], e[k]);
        assert.equal(b[k], (r.metrics ?? r.eval)[k]);
      }
      if (prev) {
        const a = prev.result;
        assert(noExtraArtifacts(a, b) && b.coveredRatio >= a.coveredRatio && b.lineLength <= a.lineLength && b.visibleColorSamples <= a.visibleColorSamples);
        if (stack.length < a.decorations.length) assert(lossless(prev, v));
      }
      prev = v;
      if (!t && route !== 'v55') continue;
      const pix = composite(stack, g);
      const out = new Uint8Array(g.zone.length * 4);
      for (let i = 0; i < g.zone.length; i++) {
        const k = i * 4,
          a = pix[k + 3] / 255;
        for (let j = 0; j < 3; j++) {
          const bg = (c.bg?.[k + j] ?? 0) + (1 - (c.bg?.[k + 3] ?? 0) / 255) * [58, 80, 94][j];
          out[k + j] = Math.round(pix[k + j] * a + bg * (1 - a));
        }
        out[k + 3] = g.zone[i] === 1 ? (v.mask[i] & 1 ? 1 : 2) : 0;
      }
      fs.writeFileSync(dir + name + '.raw', out);
      rows.push({
        id,
        route: t ? route : 'seed',
        seconds: t,
        coverage: b.coveredRatio * 100,
        layers: stack.length,
        spill: b.spillSamples,
        leak: b.leakSamples,
        visible: b.visibleColorSamples,
        exposed: b.exposedSamples,
        lines: b.lineCount,
        length: b.lineLength,
        background: b.backgroundLoss,
        patch: b.largestLeakArea,
        accepted: r.stats?.accepted ?? 0,
        width: g.width,
        height: g.height
      });
    }
  }
}
fs.writeFileSync(dir + 'metrics.csv', [Object.keys(rows[0]), ...rows.map(r => Object.values(r))].join('\n') + '\n');
