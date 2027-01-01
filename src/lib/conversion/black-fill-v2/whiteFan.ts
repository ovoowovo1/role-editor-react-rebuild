import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { contained, footprint, place } from './compositor';
import { type Grid, type Material, type Pose, type Shape, WHITE_WORKING_BUDGET, WHITE_WORKING_BUDGET_STEP } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

/** Keep each unlimited fan trial finite, while permitting larger drafts as
 * search progresses. An explicit user limit remains authoritative. */
export function whiteFanBudget(limit: number, currentLayers: number, round: number) {
  return Number.isFinite(limit) ? limit : Math.max(WHITE_WORKING_BUDGET + round * WHITE_WORKING_BUDGET_STEP, currentLayers + WHITE_WORKING_BUDGET_STEP);
}

interface FanProfile {
  steps: number;
  spacing: number;
  depthFactor: number;
  budget: number;
}

// Dense fans spend thousands of layers in the inner rings before they reach
// the boundary. Wider radial stamps and larger ring spacing give the search
// complete, progressively denser alternatives without exceeding a user cap.
const sparseProfiles: readonly FanProfile[] = [
  { steps: 12, spacing: 0.09, depthFactor: 2.5, budget: 400 },
  { steps: 16, spacing: 0.09, depthFactor: 2, budget: 500 },
  { steps: 16, spacing: 0.054, depthFactor: 1.5, budget: 850 },
  { steps: 24, spacing: 0.036, depthFactor: 1, budget: 2000 },
  { steps: 38, spacing: 0.036, depthFactor: 1, budget: 3200 }
];

export function sparseWhiteFanProfile(limit: number, round: number): FanProfile | undefined {
  const profile = sparseProfiles[round];
  return profile && limit >= profile.budget ? profile : undefined;
}

// Paint from the perimeter toward each pocket. Adjacent spokes overlap so
// each incoming translucent body is behind the white rim of the next turn.
export function whiteFan(shape: Shape, m: Material, cap: number, seed: number, minScale = ORIGINAL_DECO_MIN_SCALE, profile?: FanProfile): Pose[] {
  const stack: Pose[] = [];
  if (cap < 1) return stack;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const pockets = shape.foci?.length ? shape.foci : [{ focus: shape.focus, radius: shape.radius }];
  const steps = profile?.steps ?? (seed >= 12 ? 38 : Math.floor(seed / 3) % 4 < 2 ? 24 : 32);
  const spacing = profile?.spacing ?? [0.014, 0.009, 0.005][seed % 3];
  const taper = seed >= 12 ? 0.62 : 1;
  const width = Math.max(0.013, 0.55 / steps);
  const depth = taper * 0.076 * (profile?.depthFactor ?? 1);
  const phase = seed * 2.399963;
  const twist = [0.3, -0.3, 0.72, -0.72][Math.floor(seed / 3) % 4];
  for (let pIdx = 0; pIdx < pockets.length && stack.length < cap; pIdx++) {
    const pocket = pockets[pIdx];
    if (pocket.radius <= 0) continue;
    let maxR = 0;
    for (const v of shape.polygon) {
      const d = Math.hypot(v.x - pocket.focus.x, v.y - pocket.focus.y);
      if (d > maxR) maxR = d;
    }
    const pocketLimit = stack.length + Math.ceil((cap - stack.length) / (pockets.length - pIdx));
    let missStreak = 0;
    for (let r = pocket.radius * 0.86; r <= maxR && stack.length < pocketLimit; r *= 1 + spacing * taper) {
      // Keep the first spokes inside the pocket. Skipping small rings exposes
      // the cyan body of every subsequent stroke to the screening pass.
      const sx = Math.max(floorScale, r * depth),
        sy = Math.max(floorScale, r * width);
      let added = 0;
      for (let j = 0; j < steps; j++) {
        const a = phase + (j * 2 * Math.PI) / steps + Math.log(r) * twist;
        const c = Math.cos(a),
          s = Math.sin(a);
        const at = { x: pocket.focus.x + r * c, y: pocket.focus.y + r * s };
        const q = place(m, at, sx, sy, a + Math.PI + Math.atan((0.16 * sx) / sy), { x: -5.5, y: 0 });
        if (!contained(q, shape)) continue;
        stack.push(q);
        added++;
        if (stack.length === pocketLimit) break;
      }
      if (!added) {
        if (++missStreak >= 4) break;
      } else missStreak = 0;
    }
  }
  return stack.reverse();
}

// Accumulate the visible cyan contribution front-to-back, discarding a whole
// stroke before it can expose its coloured body. Verify the survivors again
// with the editor compositor, which rounds each channel after every layer.
export function screenFan(stack: Pose[], grid: Grid, limit: number) {
  const opaque = new Float32Array(grid.zone.length);
  const debt = new Float32Array(grid.zone.length);
  const out: Pose[] = [];
  const indices: number[] = [],
    alpha: number[] = [],
    cyan: number[] = [];
  for (let n = stack.length - 1; n >= 0; n--) {
    const pose = stack[n];
    let reject = false;
    indices.length = 0;
    alpha.length = 0;
    cyan.length = 0;
    footprint(
      pose,
      grid,
      (i, c) => {
        const remain = 1 - opaque[i];
        const a = (remain * c[3]) / 255;
        const cost = debt[i] + a * Math.max(0, Math.min(c[1], c[2]) - c[0]);
        if (cost > limit) {
          reject = true;
          return false;
        }
        indices.push(i);
        alpha.push(1 - remain + a);
        cyan.push(cost);
      },
      undefined,
      opaque,
      true
    );
    if (reject || !indices.length) continue;
    for (let i = 0; i < indices.length; i++) {
      opaque[indices[i]] = alpha[i] > 0.9999 ? 1 : alpha[i];
      debt[indices[i]] = cyan[i];
    }
    out.push(pose);
  }
  return out.reverse();
}

// Rescue a sparse fan whose coarse-clean draft collapses at fine screening.
// Keep the existing geometry when it survives. A second phase must dominate
// the primary coarse draft and survive fine screening completely.
export function screenSparseWhiteFan(
  shape: Shape,
  m: Material,
  budget: number,
  minScale: number,
  profile: FanProfile,
  fanGrid: Grid,
  threshold: number,
  cyanLimit: number,
  fanLimit: number,
  tryAlternate: boolean
): Pose[] {
  const draft = (phase: number) => screenFan(whiteFan(shape, m, budget, phase, minScale, profile), shape.grid, fanLimit);
  const primary = draft(16);
  const finish = (stack: Pose[]) => screenFan(stack, fanGrid, fanLimit);
  const primaryFine = finish(primary);
  const wasm = getBlackFillWasmSync();
  if (!tryAlternate || !wasm || !primary.length || primaryFine.length * 2 >= primary.length) return primaryFine;
  const mask = new Uint8Array(shape.grid.zone.length),
    cells = new Uint8Array(mask.length);
  const evaluate = (stack: Pose[]) => wasm.validateWhiteStack(stack, shape.grid, threshold, cyanLimit, mask, cells);
  const old = evaluate(primary);
  if (!old || old.leakSamples || !old.coveredRatio) return primaryFine;
  const alternate = draft(19);
  if (!alternate.length || alternate.length > primary.length) return primaryFine;
  const next = evaluate(alternate);
  if (!next || next.leakSamples || next.coveredRatio < old.coveredRatio || (next.coveredRatio === old.coveredRatio && alternate.length === primary.length))
    return primaryFine;
  const screened = finish(alternate);
  return screened.length === alternate.length ? screened : primaryFine;
}
