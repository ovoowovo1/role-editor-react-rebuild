import { bandSearch, rimFinisher } from './edgeBands';
import { fringeCandidates, reinforce } from './fringeRepair';
import { propose, type gapMap } from './adaptiveFill';
import type { Checked } from './precision';
import type { BlackFillV2Result, Grid, Material, Shape } from './types';

// A complete fan can replace a tiny, spotless preview. Judge the whole
// verified layout against the configured tolerance, not black per-layer gain.
export function improvesWhite(next: BlackFillV2Result, old: BlackFillV2Result | undefined, maxLeakRatio: number) {
  if (!next.verification?.covered || next.spillSamples) return false;
  // Preserve the existing first-preview behaviour for both white materials.
  // Later passes may reduce an initially high leak count, never increase it.
  if (!old?.verification) return true;
  const budget = Math.floor(next.verification.total * Math.max(0, maxLeakRatio));
  if (next.leakSamples > Math.max(old.leakSamples, budget)) return false;
  const gain = next.verification.covered - old.verification.covered;
  if (gain < 0) return false;
  if (gain > 0) return gain > next.leakSamples - old.leakSamples;
  return next.leakSamples < old.leakSamples ||
    (next.leakSamples === old.leakSamples && next.decorations.length < old.decorations.length);
}

export function whitePatchSearch(shape: Shape, pool: Material[], grid: Grid, threshold: number,
  cyanLimit: number, minScale: number, cap: number) {
  const bands = bandSearch(shape, pool, grid, true, threshold, minScale);
  const rim = rimFinisher(shape, pool, grid, true, threshold, cyanLimit, minScale);
  let fringe = 0;
  return (current: Checked, cells: Uint8Array, gaps: ReturnType<typeof gapMap>[], seed: number) => {
    const { stack, result } = current;
    const room = cap - stack.length;
    if (room > 0) {
      if (result.leakSamples && seed % 16 === 12) {
        const ids = fringeCandidates(stack, grid, cells, true, threshold);
        if (ids.length) return reinforce(stack, [ids[fringe++ % ids.length]], room);
      }
      if (rim.hasPending() || (result.coveredRatio > 0.975 && seed % 4 === 2)) {
        const trial = rim.next(stack, cells, cap);
        if (trial) return trial;
      }
      if (seed % 2 === 0 || result.coveredRatio >= 0.8) {
        const trial = bands(stack, cells, seed, cap);
        if (trial) return trial;
      }
    }
    const gap = gaps.length ? gaps[seed % gaps.length](Math.floor(seed / gaps.length)) : null;
    return propose(stack, shape, pool, gap, seed, cap, true, threshold, minScale);
  };
}
