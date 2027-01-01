import { startBlackFillV2 } from '../src/lib/conversion/blackAreaFillWorkerClient.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { fillCases } from '../src/test/blackFillFixtures.ts';
const parts = filterPartOptionsByCamp('deco', 'skydow');
const rgba = new Uint8Array(await (await fetch('/rgba')).arrayBuffer());
let session,
  generation = 0;
window.runs = [];
window.errors = [];
window.start = experimentalV56 => {
  const token = ++generation;
  const run = { updates: [], late: 0 };
  window.runs.push(run);
  let best = null;
  session = startBlackFillV2(
    {
      draft: fillCases.egg,
      parts,
      atlas: { width: window.w, height: window.h, rgba },
      experimentalV56: experimentalV56 && !window.v57,
      experimentalV57: experimentalV56 && window.v57,
      options: {
        preferredLayerCount: 40,
        maxLayerCount: 40,
        blackThreshold: 32,
        positionRange: 60,
        targetCoverage: 0.99
      }
    },
    p => {
      if (token !== generation) {
        run.late++;
        return;
      }
      if (!p.best || p.best === best) return;
      const r = p.best;
      if (r.spillSamples || r.decorations.length > 40) window.errors.push('quality');
      if (experimentalV56 && best && (r.coveredRatio < best.coveredRatio || r.exposedSamples > best.exposedSamples || r.lineLength > best.lineLength))
        window.errors.push('regression');
      best = r;
      run.updates.push([best.coveredRatio, best.lineLength, best.decorations.length]);
    },
    e => window.errors.push(e || 'failed')
  );
  window.stopTest = () => {
    generation++;
    return !!best && session.stopAndApply() === best && !session.stopAndApply();
  };
  window.cancelTest = () => {
    generation++;
    session.cancel();
    return session.stopAndApply() === null;
  };
};
