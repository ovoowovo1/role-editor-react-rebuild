import { bandSearch, poseKey, rimFinisher } from './edgeBands';
import { fringeCandidates, reinforce } from './fringeRepair';
import { propose, type gapMap } from './adaptiveFill';
import { precisionGrid, type Checked, type RedundancyReport } from './precision';
import { evalBlockUnderCurWasm, getBlackFillWasmSync } from './wasmKernel';
import {
  runPinwheelCascade,
  spiralTrial,
  whiteSpec,
  measureWhiteContour,
  shouldUseTightThirdSeed,
  isNearCentralWhitePocket,
  type PinwheelVerifyResult,
  type WhiteMaterialSpec
} from './whiteFillGeometry';
import { createWhiteOpacityPruner, stretchWhiteRun } from './whiteBudget';
import type { BlackFillV2Result, Grid, Material, Pose, Shape } from './types';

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
  return next.leakSamples < old.leakSamples || (next.leakSamples === old.leakSamples && next.decorations.length < old.decorations.length);
}

interface SinkGrowthPlan {
  angles: number[];
  gap: number;
  blockLims: number[];
  outsideIn?: boolean;
  leakWeight?: number;
  workingLimit?: number;
  rounds?: number;
  budgetMs?: number;
  fineScreen?: boolean;
  layerExponent?: number;
  spec: WhiteMaterialSpec;
}

/** Shared bounded proposal engine. Coarse checks rank/filter layouts; the
 * caller still makes the independent 8× acceptance decision. */
function createSinkGrowth(
  shape: Shape,
  material: Material | undefined,
  threshold: number,
  cyanLimit: number,
  minScale: number,
  cap: number,
  maxLeakRatio: number,
  minRoom: number,
  timeBudgetMs: number,
  plan: (turn: number, cleanup: boolean, stackLength: number, coverage: number) => SinkGrowthPlan
) {
  const coarseMask = new Uint8Array(shape.grid.zone.length);
  const coarseCells = new Uint8Array(shape.grid.zone.length);
  let fineScratch: { grid: Grid; mask: Uint8Array; cells: Uint8Array } | undefined;
  let cleanupSource: Pose[] | undefined;
  let cleanupCursor = 0;
  let cleanupQueue: Pose[][] = [];
  let retrySource: Pose[] | undefined;
  let retryCandidates: readonly { st: Pose[]; score: number }[] = [];
  const grow = (stack: Pose[], turn: number, cleanup = false, rankCleanup = false, allowRetry = false): Pose[] | null => {
    retrySource = undefined;
    retryCandidates = [];
    if (rankCleanup && cleanupSource === stack && cleanupQueue.length) return cleanupQueue.shift() ?? null;
    cleanupQueue = [];
    cleanupSource = rankCleanup ? stack : undefined;
    const wasm = getBlackFillWasmSync();
    const remaining = cap - stack.length;
    if (!wasm || !material || remaining < minRoom) return null;
    const evaluate = (poses: readonly Pose[]): PinwheelVerifyResult | null => {
      const m = wasm.validateWhiteStack(poses, shape.grid, threshold, cyanLimit, coarseMask, coarseCells);
      return m
        ? {
            coveredRatio: m.coveredRatio,
            leakRatio: m.leakRatio,
            mask: coarseMask.slice(),
            cells: coarseCells.slice()
          }
        : null;
    };
    const initial = evaluate(stack);
    if (!initial) return null;
    const leakFloor = Math.max(maxLeakRatio, initial.leakRatio);
    const proposeVariant = (variant: number) => {
      const { spec, workingLimit, rounds = 1, budgetMs, fineScreen, ...geometry } = plan(variant, cleanup, stack.length, initial.coveredRatio);
      if (fineScreen && !fineScratch) {
        const grid = precisionGrid(shape, 2);
        fineScratch = { grid, mask: new Uint8Array(grid.zone.length), cells: new Uint8Array(grid.zone.length) };
      }
      const fine = fineScreen ? fineScratch : undefined;
      const fineInitial = fine ? wasm.validateWhiteStack(stack, fine.grid, threshold, cyanLimit, fine.mask, fine.cells) : undefined;
      const fineLeakCap = Math.max(maxLeakRatio, fineInitial?.leakRatio ?? 0);
      const trialCap = Math.min(cap, stack.length + (workingLimit ?? Infinity));
      const added = runPinwheelCascade(
        stack,
        initial,
        shape,
        material,
        spec,
        trialCap,
        poses => {
          const result = evaluate(poses);
          return result && result.leakRatio <= leakFloor ? result : null;
        },
        {
          ...geometry,
          maxRounds: rounds,
          leakWeight: geometry.leakWeight ?? 10,
          lookaheadRounds: 0,
          targetGaps: true,
          threshold,
          concentrateCyan: cyanLimit,
          deadlineMs: performance.now() + (budgetMs ?? timeBudgetMs * rounds),
          onRankedCandidates:
            allowRetry && spec.third && !cleanup && !rankCleanup && rounds === 1
              ? candidates => {
                  retrySource = stack;
                  retryCandidates = candidates;
                }
              : undefined,
          verifyFine: poses => {
            if (poses.slice(0, poses.length - stack.length).some(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) < minScale)) return false;
            if (!fine) return true;
            const result = wasm.validateWhiteStack(poses, fine.grid, threshold, cyanLimit, fine.mask, fine.cells);
            return !!result && result.leakRatio <= fineLeakCap && !result.spillSamples;
          }
        }
      );
      return added && added.stack.length > stack.length ? added : null;
    };
    if (!rankCleanup) return proposeVariant(turn)?.stack ?? null;
    // Rank a bounded batch on the existing coarse grid. Keep the other
    // proposals for exact retry only while the verified incumbent is unchanged.
    const ranked: { stack: Pose[]; score: number }[] = [];
    for (let i = 0; i < 3; i++) {
      const proposed = proposeVariant(cleanupCursor++);
      if (!proposed) continue;
      const gain = proposed.eval.coveredRatio - initial.coveredRatio;
      const reduction = initial.leakRatio - proposed.eval.leakRatio;
      const added = proposed.stack.length - stack.length;
      ranked.push({ stack: proposed.stack, score: (gain + 20 * reduction) / added ** 0.72 });
    }
    ranked.sort((a, b) => b.score - a.score);
    cleanupQueue = ranked.map(candidate => candidate.stack);
    return cleanupQueue.shift() ?? null;
  };
  // Only spend on the finer screen after an actual exact rejection. This
  // cannot change the primary proposal, and the worker still verifies 8×.
  const retry = (stack: Pose[], rejected: Pose[]): Pose[] | null => {
    if (retrySource !== stack || !retryCandidates.length) return null;
    const candidates = retryCandidates;
    retrySource = undefined;
    retryCandidates = [];
    const wasm = getBlackFillWasmSync();
    if (!wasm) return null;
    const key = (poses: Pose[]) =>
      poses
        .slice(0, poses.length - stack.length)
        .map(poseKey)
        .join(';');
    const seen = new Set([key(rejected)]);
    const alternatives = candidates
      .map(c => c.st)
      .filter(poses => {
        const added = poses.length - stack.length;
        if (added <= 0 || poses.slice(0, added).some(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) < minScale)) return false;
        const k = key(poses);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    if (!alternatives.length) return null;
    const g = fineScratch?.grid ?? precisionGrid(shape, 2);
    fineScratch ??= { grid: g, mask: new Uint8Array(g.zone.length), cells: new Uint8Array(g.zone.length) };
    const rgba = new Uint8Array(g.zone.length * 4);
    const opaque = new Float32Array(g.zone.length);
    wasm.composite(stack, g, rgba);
    for (let i = 0; i < opaque.length; i++) opaque[i] = rgba[i * 4 + 3] === 255 ? 1 : 0;
    const base = evalBlockUnderCurWasm([], g, rgba, opaque, null, threshold, cyanLimit);
    if (!base) return null;
    let best: Pose[] | null = null;
    let bestScore = 0;
    for (const poses of alternatives) {
      const added = poses.length - stack.length;
      const result = evalBlockUnderCurWasm(poses.slice(0, added), g, rgba, opaque, null, threshold, cyanLimit);
      if (!result || result.leakRatio > base.leakRatio) continue;
      const score = (result.coveredRatio - base.coveredRatio) / added;
      if (score > bestScore) {
        best = poses;
        bestScore = score;
      }
    }
    return best;
  };
  return Object.assign(grow, { retry });
}

/** Previously verified Royal-only patch, retained for the smaller budgets. */
export function createRoyalSinkPatch(
  shape: Shape,
  material: Material | undefined,
  threshold: number,
  cyanLimit: number,
  minScale: number,
  cap: number,
  maxLeakRatio: number,
  timeBudgetMs = 450
) {
  const spec = whiteSpec(false, threshold);
  return createSinkGrowth(shape, material, threshold, cyanLimit, minScale, cap, maxLeakRatio, 4, timeBudgetMs, turn => ({
    spec,
    angles: Array.from({ length: 12 }, (_, i) => [Math.PI / 8, Math.PI / 16, 0][turn % 3] + (i * Math.PI) / 6),
    gap: Math.min(spec.baseGap, 0.38),
    blockLims: [4, 8, 16],
    leakWeight: 8
  }));
}

/** Reclaim a few occluded layers and spend the same slots on a nearby gap.
 * Neither the removal nor the new band is ever published separately. */
export function createRoyalWhiteReallocation(
  shape: Shape,
  material: Material | undefined,
  threshold: number,
  cyanLimit: number,
  minScale: number,
  cap: number
) {
  const prune = createWhiteOpacityPruner(shape.grid, undefined, 5);
  const patch = createRoyalSinkPatch(shape, material, threshold, cyanLimit, minScale, cap, 0);
  let source: Checked | undefined;
  let reduced: Pose[] | null = null;
  let turn = 0;
  return (current: Checked): Pose[] | null => {
    if (source !== current) {
      source = current;
      reduced = null;
      turn = 0;
    }
    if (!reduced || turn >= 3) {
      reduced = prune(current);
      turn = 0;
    }
    if (!reduced) return null;
    return patch(reduced, [1, 0, 2][turn++]);
  };
}

/** Larger, coupled strips grow outward from existing clean-white coverage.
 * Outside-in fitting varies the depth of consecutive stamps but keeps their
 * coloured tips under the current sink, rather than exposing a random body. */
export function createDirectedWhiteGrowth(
  shape: Shape,
  material: Material | undefined,
  threshold: number,
  cyanLimit: number,
  minScale: number,
  cap: number,
  maxLeakRatio: number,
  timeBudgetMs = 450
) {
  const spec = whiteSpec(true, threshold);
  const fitted = material ? { ...spec, contour: measureWhiteContour(material, threshold) } : spec;
  const tightGrowth = shouldUseTightThirdSeed(shape, threshold, cyanLimit > 0) && isNearCentralWhitePocket(shape);
  return createSinkGrowth(shape, material, threshold, cyanLimit, minScale, cap, maxLeakRatio, 16, timeBudgetMs, (turn, cleanup, stackLength, coverage) => {
    if (!cleanup && stackLength >= 320 && coverage >= 0.23 && tightGrowth && turn % 3 !== 2) {
      const established = stackLength >= 370 && coverage >= 0.35;
      // Rotate the angular lattice once the sink has spread, then rank by
      // true marginal coverage per layer when most of the target is filled.
      const offset = established && coverage < 0.5 ? Math.PI / 16 : 0;
      // A mature sink has a wider clean anchor. Tighter shingle spacing
      // covers more of the remaining perimeter without exposing its tip.
      const mature = stackLength >= 530 && coverage >= 0.64;
      const remaining = cap - stackLength;
      const gap = mature && turn % 3 === 0 && remaining >= 44 ? 0.18 : mature && turn % 3 === 0 && remaining <= 20 ? 0.2 : turn % 3 === 0 ? 0.24 : 0.22;
      return {
        spec,
        angles: Array.from({ length: 16 }, (_, i) => offset + (i * Math.PI) / 8),
        layerExponent: established && coverage >= 0.5 && cap - stackLength >= 48 ? 1 : undefined,
        gap,
        blockLims: [8, 16, 32, 48],
        workingLimit: 48,
        rounds: 2,
        budgetMs: 2500,
        fineScreen: true
      };
    }
    if (cleanup) {
      // Alternate fitted-rim orientations to find a broad white underlay
      // that also hides the existing coloured fringe. The exact caller
      // requires a strict reduction of old leakage in this mode.
      const angle = [0, Math.PI / 12, Math.PI / 24, Math.PI / 8][turn % 4];
      return {
        spec: fitted,
        angles: Array.from({ length: 12 }, (_, i) => angle + (i * Math.PI) / 6),
        gap: turn % 8 < 4 ? 0.3 : 0.22,
        blockLims: [8, 16, 32],
        workingLimit: 64,
        rounds: 2
      };
    }
    const variant = turn % 4;
    const offset = ((Math.floor(turn / 4) % 3) * Math.PI) / 24;
    return {
      spec: variant === 2 ? fitted : spec,
      angles: Array.from({ length: 12 }, (_, i) => offset + (i * Math.PI) / 6),
      gap: Math.min(spec.baseGap, [0.3, 0.22, 0.3, 0.38][variant]),
      blockLims: [8, 16, 32],
      workingLimit: 32,
      outsideIn: variant === 0
    };
  });
}

/** Royal has a broader, straight rim. Once a useful white sink exists,
 * try a wide band first, then a two-band continuation. The shared engine
 * preserves the budget and scale, and the caller independently verifies
 * all exact pixels before publishing the expanded layout. */
export function createRoyalDirectedWhiteGrowth(
  shape: Shape,
  material: Material | undefined,
  threshold: number,
  cyanLimit: number,
  minScale: number,
  cap: number,
  maxLeakRatio: number,
  timeBudgetMs = 450
) {
  const spec = whiteSpec(false, threshold);
  return createSinkGrowth(shape, material, threshold, cyanLimit, minScale, cap, maxLeakRatio, 32, timeBudgetMs, turn => {
    const variant = turn % 6;
    const rounds = [1, 2, 1, 2, 1, 2][variant];
    const offset = ((Math.floor(turn / 6) % 3) * Math.PI) / 24;
    return {
      spec,
      angles: Array.from({ length: 12 }, (_, i) => offset + (i * Math.PI) / 6),
      gap: Math.min(Math.ceil(spec.baseGap * 100) / 100, [0.52, 0.38, 0.46, 0.52, 0.38, 0.46][variant]),
      blockLims: [8, 16, 32],
      workingLimit: 32 * rounds,
      rounds,
      outsideIn: variant === 5
    };
  });
}

/** Move overlapping white strokes together, instead of adding more layers.
 * Keep a small queue of promising coarse trials per verified snapshot. The
 * worker checks each candidate against the exact 8× coverage/artifact floors. */
export function createWhiteRunRefinement(shape: Shape, third: boolean, threshold: number, cyanLimit: number, minScale: number) {
  const spec = whiteSpec(third, threshold);
  const mask = new Uint8Array(shape.grid.zone.length);
  const cells = new Uint8Array(shape.grid.zone.length);
  let source: Checked | undefined;
  let baseline: { coveredRatio: number; leakRatio: number } | null = null;
  let cursor = 0;
  let pending: Pose[][] = [];
  const seen = new Set<string>();
  return (current: Checked): Pose[] | null => {
    const wasm = getBlackFillWasmSync();
    if (!wasm || current.stack.length < 3) return null;
    // A colour defect smaller than one coarse cell is invisible to this
    // ranker. Leave it to the existing exact seam/gap search instead.
    const finePerCoarseCell = (current.result.verification?.total ?? shape.grid.total) / Math.max(1, shape.grid.total);
    if (current.result.leakSamples > 0 && current.result.leakSamples < finePerCoarseCell) return null;
    const evaluate = (poses: readonly Pose[]) => wasm.validateWhiteStack(poses, shape.grid, threshold, cyanLimit, mask, cells);
    if (source !== current) {
      source = current;
      baseline = evaluate(current.stack);
      seen.clear();
      pending = [];
    }
    if (!baseline) return null;
    if (pending.length) return pending.shift() ?? null;
    const ranked: { poses: Pose[]; score: number }[] = [];
    for (let i = 0; i < 16; i++) {
      const index = cursor++;
      const poses = third ? spiralTrial(current.stack, shape, index) : stretchWhiteRun(current.stack, shape, spec, index);
      if (!poses || poses.some(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) < minScale)) continue;
      const key = poses.map(poseKey).join(';');
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 96) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      const result = evaluate(poses);
      if (!result) continue;
      const gain = result.coveredRatio - baseline.coveredRatio;
      const leakDelta = result.leakRatio - baseline.leakRatio;
      if (gain <= 0 || leakDelta > 1 / shape.grid.total) continue;
      ranked.push({ poses, score: gain - 4 * leakDelta });
    }
    ranked.sort((a, b) => b.score - a.score);
    pending = ranked.slice(0, 3).map(r => r.poses);
    return pending.shift() ?? null;
  };
}

/** Batch nearby fringe reinforcements at their original painter depths.
 * Try overlapping ranked subsets, and reuse the list until exact acceptance
 * replaces the incumbent. The caller must verify strict leakage reduction. */
export function createWhiteFringeBatch(grid: Grid, threshold: number) {
  let source: Checked | undefined;
  let indices: number[] = [];
  let cursor = 0;
  return (current: Checked, cells: Uint8Array, room: number): Pose[] | null => {
    if (room < 4 || !current.result.leakSamples) return null;
    if (source !== current) {
      source = current;
      indices = fringeCandidates(current.stack, grid, cells, true, threshold);
      cursor = 0;
    }
    while (cursor * 4 < indices.length) {
      const offset = cursor * 4;
      const size = cursor++ % 2 === 0 ? 8 : 4;
      const selected = indices.slice(offset, offset + Math.min(room, size));
      if (selected.length < 2) continue;
      const trial = reinforce(current.stack, selected, room);
      if (trial.length > current.stack.length) return trial;
    }
    return null;
  };
}

/** Reinforce a white lip at its own painter depth by exchanging layers
 * that have no unique solid/masking samples in the coarse redundancy map. */
export function createWhiteFringeExchange(grid: Grid, threshold: number, rank: (checked: Checked) => RedundancyReport) {
  let source: Checked | undefined;
  let choices: { index: number; drops: number[] }[] = [];
  let cursor = 0;
  return (current: Checked, cells: Uint8Array): Pose[] | null => {
    if (!current.result.leakSamples || current.stack.length < 3) return null;
    if (source !== current) {
      source = current;
      choices = [];
      cursor = 0;
      const fringe = fringeCandidates(current.stack, grid, cells, true, threshold).slice(0, 4);
      if (fringe.length) {
        const report = rank(current);
        const weak = current.stack
          .map((_, i) => i)
          .filter(i => report.soleSolid[i] === 0 && report.soleMask[i] === 0)
          .slice(0, 4);
        for (const index of fringe) {
          const drops = weak.filter(i => i !== index);
          if (drops.length > 1) choices.push({ index, drops: drops.slice(0, 2) });
          if (drops.length) choices.push({ index, drops: drops.slice(0, 1) });
          if (drops.length > 1) choices.push({ index, drops: drops.slice(1, 2) });
        }
      }
    }
    const choice = choices[cursor++];
    if (!choice) return null;
    const expanded = reinforce(current.stack, [choice.index], 1);
    if (expanded.length !== current.stack.length + 1) return null;
    const drops = new Set(choice.drops);
    // The new copy was inserted immediately below its source. Translate
    // original indices instead of comparing Pose identity (duplicates allowed).
    return expanded.filter((_, i) => i === choice.index || !drops.has(i > choice.index ? i - 1 : i));
  };
}

export function whitePatchSearch(
  shape: Shape,
  pool: Material[],
  grid: Grid,
  threshold: number,
  cyanLimit: number,
  minScale: number,
  cap: number,
  third = true,
  maxLeakRatio = 0.0002
) {
  const bands = bandSearch(shape, pool, grid, true, threshold, minScale);
  const rim = rimFinisher(shape, pool, grid, true, threshold, cyanLimit, minScale);
  // Third-camp cyan fringes need different geometry; do not change its search until the same quality gate passes.
  const sinkPatch = third ? null : createRoyalSinkPatch(shape, pool[0], threshold, cyanLimit, minScale, cap, maxLeakRatio);
  let fringe = 0;
  return (current: Checked, cells: Uint8Array, gaps: ReturnType<typeof gapMap>[], seed: number) => {
    const { stack, result } = current;
    const room = cap - stack.length;
    if (room > 0) {
      if (sinkPatch && room >= 4 && seed % 8 === 4) {
        const directed = sinkPatch(stack, Math.floor(seed / 8));
        if (directed) return directed;
      }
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
