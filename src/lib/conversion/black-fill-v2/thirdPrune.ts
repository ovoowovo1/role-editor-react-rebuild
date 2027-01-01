import { footprint } from './compositor';
import type { Checked, createVerifier } from './precision';
import type { Grid, Pose } from './types';

// The wave adds its finishing strokes behind the existing stack. Probe
// progressively shorter tails. Never infer validity from the cut size:
// a deletion can expose cyan. Only exact, verified candidates are retained.
export async function shortenThirdWave(start: Checked, verifier: Pick<ReturnType<typeof createVerifier>, 'check'>, checkpoint: () => Promise<boolean>) {
  const total = start.result.verification?.total;
  if (!total || start.result.coveredRatio < 0.99 || start.stack.some(p => p.m.part.code !== 'third_deco_45')) return start;
  const floor = Math.ceil(total * 0.99);
  let best = start;
  let step = Math.max(1, Math.floor(start.stack.length / 8));
  while (step && best.stack.length > 1) {
    if (!(await checkpoint())) break;
    const candidate = await verifier.check(best.stack.slice(step), best, true, floor);
    if (
      typeof candidate !== 'string' &&
      candidate.result.verification?.total === total &&
      candidate.result.verification.covered >= floor &&
      !candidate.result.spillSamples &&
      candidate.result.leakSamples <= best.result.leakSamples &&
      candidate.result.largestLeakArea <= best.result.largestLeakArea
    ) {
      best = candidate;
    } else {
      step = Math.floor(step / 2);
    }
  }
  return best;
}

export async function pruneThird(stack: Pose[], grid: Grid, checkpoint: () => Promise<boolean>) {
  if (!stack.length || stack.some(p => p.m.part.code !== 'third_deco_45')) return null;
  if (!(await checkpoint())) return null;
  const n = grid.zone.length;
  const closed = new Float32Array(n);
  const depth = new Float32Array(n);
  const cutoff = new Int32Array(n);
  const screen = { ...grid, zone: grid.zone.map(z => (z === 1 || z === 3 ? 1 : 0)) };
  // Scan from the viewer inward. -log(transmittance) adds across
  // overlapping strokes. Only count untinted white in front of the body.
  let last = performance.now();
  for (let j = stack.length - 1; j >= 0; j--) {
    if (performance.now() - last > 80) {
      if (!(await checkpoint())) return null;
      last = performance.now();
    }
    footprint(
      stack[j],
      screen,
      (i, c) => {
        if (c[0] < 252) {
          closed[i] = 1;
          cutoff[i] = j;
          return;
        }
        depth[i] -= Math.log(Math.max(1e-6, 1 - c[3] / 255));
        if (depth[i] >= 9) {
          closed[i] = 1;
          cutoff[i] = j;
        }
      },
      undefined,
      closed,
      true
    );
  }
  const keep: Pose[] = [];
  // Each deletion consumes some of that opacity. Never use the same
  // surplus twice. The final composite is independently verified at 8x.
  const indices: number[] = [];
  const values: number[] = [];
  for (let j = 0; j < stack.length; j++) {
    if (performance.now() - last > 80) {
      if (!(await checkpoint())) return null;
      last = performance.now();
    }
    let count = 0,
      ok = true;
    footprint(
      stack[j],
      screen,
      (i, c) => {
        if (j < cutoff[i]) return;
        const remaining = depth[i] + Math.log(Math.max(1e-6, 1 - c[3] / 255));
        if (remaining < 3.9) {
          ok = false;
          return false;
        }
        indices[count] = i;
        values[count++] = remaining;
      },
      undefined,
      undefined,
      true
    );
    if (!ok) keep.push(stack[j]);
    else for (let k = 0; k < count; k++) depth[indices[k]] = values[k];
  }
  return keep.length && keep.length < stack.length ? keep : null;
}
