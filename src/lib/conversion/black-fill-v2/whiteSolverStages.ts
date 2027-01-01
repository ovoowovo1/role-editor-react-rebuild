import { contained, place } from './compositor';
import type { Verified } from './qualityValidator';
import { resolveEffectiveMinScale } from './reachability';
import type { SearchControl } from './searchControlTypes';
import { makeGrid } from './shapeAnalysis';
import type { BlackFillV2Result, FillRequest, Grid, Material, Pose, Shape } from './types';
import type { ensureBlackFillWasm } from './wasmKernel';
import { pocketExtensions, repairWhiteBudget, stretchWhiteRun, type WhiteTrial } from './whiteBudget';
import {
  buildBaseSweep,
  buildContourVortex,
  buildMultiBandSweep,
  buildMultiPocketSeedTrunks,
  buildPocketSeedTrunk,
  buildRimSweep,
  buildRingsBase,
  growPocketBranches,
  hasNarrowWhitePocket,
  isNearCentralWhitePocket,
  type PinwheelVerifyResult,
  royalSpiral,
  runPinwheelCascade,
  runThirdSeed,
  shouldUseTightThirdSeed,
  slideWhiteEdge,
  spiralTrial,
  type WhiteContour,
  type whiteSpec
} from './whiteFillGeometry';
import { angleRing, coarseWhiteScore, shouldTryRoyalCentralSeed, verifyWhite, type WhiteVerification } from './whiteVerify';

type WhiteSpec = ReturnType<typeof whiteSpec>;
type BlackFillWasm = Awaited<ReturnType<typeof ensureBlackFillWasm>>;

export type WhiteSolveControl = SearchControl & {
  strategy?: 'A' | 'B' | 'C';
  onWhiteRepair?: (kind: WhiteTrial) => void;
  gpuSeed?: import('./thirdGpu').ThirdBackend;
};

export interface WhiteSolverContext {
  readonly request: FillRequest;
  readonly control: WhiteSolveControl;
  readonly third: boolean;
  readonly shape: Shape;
  readonly material: Material;
  readonly unlimited: boolean;
  readonly concentrateCyan: boolean;
  readonly offset: number;
  readonly stride: number;
  readonly threshold: number;
  readonly spec: WhiteSpec;
  readonly grid: Grid;
  readonly wasm: BlackFillWasm;
  readonly contour: WhiteContour | undefined;
  readonly fallbackCyanCap: number;
  readonly penalizeColor: boolean;
  readonly gapSchedules: readonly number[];
  readonly blockSchedules: number[][];
  readonly angleBases: readonly number[];
  readonly leakWeight: number;
  readonly fullCascadeRounds: number;
  readonly fullCascadeMs: number;
  readonly polyMean: { x: number; y: number };
  readonly pockets: readonly { focus: { x: number; y: number }; radius: number }[];
  readonly centered: boolean;
  readonly live: boolean;
  readonly axialStart: boolean;

  cap: number;
  activeCyanMode: number;
  layoutsTested: number;
  champion: Verified | undefined;
  poses: Pose[];
  bestScore: number;
  passShape: Shape;
  focusAngle: number;
  strategy: 'A' | 'B' | 'C';
  cleanSeedActive: boolean;
  cleanSeedGrid: Grid | undefined;
  removalCursor: number;
  spiralIndex: number;
  slideIndex: number;
  stretchIndex: number;
  refineIndex: number;
  reversePass: number;

  aborted(): boolean;
  stopped(): boolean;
  stopCascade(): boolean;
  verifyFineBool(stack: readonly Pose[]): boolean;
  verifyCoarseFast(stack: readonly Pose[]): PinwheelVerifyResult | null;
  publishIfBetter(stack: Pose[], checked: WhiteVerification, forceFewer: boolean, passNum: number, phase: 'verify' | 'patch' | 'compact'): boolean;
  liveRoundReporter(passNum: number, phase: 'verify' | 'patch'): (stack: Pose[], ev: PinwheelVerifyResult) => void;
  seedScreen(leakCap: number, minScale?: number, screen?: Grid): (stack: readonly Pose[]) => boolean;
}

export function refineWhiteSpiral(ctx: WhiteSolverContext, passNum: number): boolean | undefined {
  const { contour, passShape, grid, threshold, wasm } = ctx;
  const deadline = performance.now() + (contour ? 850 : 450);
  for (let i = 0; i < (contour ? 480 : 240) && performance.now() < deadline && !ctx.aborted(); i++) {
    if (ctx.stopped()) return true;
    const trial = contour && i % 2 ? slideWhiteEdge(ctx.poses, passShape, contour, ++ctx.slideIndex) : spiralTrial(ctx.poses, passShape, ++ctx.spiralIndex);
    if (!trial || !ctx.champion) continue;
    const prev = ctx.champion.result;
    const coarse = ctx.verifyCoarseFast(trial);
    if (!coarse || coarse.coveredRatio + 0.006 < prev.coveredRatio || coarse.leakRatio > prev.leakRatio + 0.005) continue;
    const fine = verifyWhite(trial, grid, threshold, wasm, ctx.activeCyanMode);
    if (!fine || fine.best.coveredRatio <= prev.coveredRatio || fine.best.leakRatio > Math.max(0.001, prev.leakRatio)) continue;
    ctx.publishIfBetter(trial, fine, false, passNum, 'patch');
  }
}

// Adjust a whole aligned run together, keeping its internal overlaps intact.
// Shorter windows let a curved boundary or a partially covered tail move independently.
export function refineWhiteRuns(ctx: WhiteSolverContext, passNum: number): boolean | undefined {
  const { passShape, shape, spec, contour, grid, threshold, wasm } = ctx;
  const limit = performance.now() + 320;
  for (let k = 0; k < 32 && ctx.champion && performance.now() < limit && !ctx.aborted(); k++) {
    if (ctx.stopped()) return true;
    const trial = stretchWhiteRun(ctx.poses, passShape, { ...spec, contour }, ctx.stretchIndex++);
    if (!trial) continue;
    ctx.layoutsTested++;
    const checked = verifyWhite(trial, grid, threshold, wasm, ctx.activeCyanMode);
    if (
      checked &&
      checked.best.coveredRatio > ctx.champion.result.coveredRatio &&
      checked.best.leakSamples <= ctx.champion.result.leakSamples &&
      checked.best.largestLeakArea <= ctx.champion.result.largestLeakArea
    ) {
      ctx.publishIfBetter(trial, checked, false, passNum, 'patch');
    }
  }
  for (let probe = 0; probe < 120 && performance.now() < limit && !ctx.aborted(); probe++) {
    if (!ctx.poses.length) break;
    if (ctx.stopped()) return true;
    const n = ++ctx.refineIndex;
    const i = Math.floor(((n * 0.61803398875) % 1) * ctx.poses.length);
    const anchor = ctx.poses[i];
    const aligned = (p: Pose) => p.deg === anchor.deg && p.sx * anchor.sx > 0 && p.sy * anchor.sy > 0;
    let lo = i;
    let hi = i;
    const span = [0, 3, 7, ctx.poses.length][n % 4];
    while (lo > 0 && i - lo < span && aligned(ctx.poses[lo - 1])) lo--;
    while (hi + 1 < ctx.poses.length && hi - i < span && aligned(ctx.poses[hi + 1])) hi++;
    const amount = [0.025, 0.07, 0.16, 0.008][Math.floor(n / 4) % 4];
    const axis = Math.floor(n / 16) % 2;
    const scale = 1 + (Math.floor(n / 32) % 3 === 2 ? -amount : amount);
    const candidate = ctx.poses.slice();
    let valid = true;
    for (let j = lo; j <= hi; j++) {
      const p = ctx.poses[j];
      const u = axis ? -p.sin : p.cos;
      const v = axis ? p.cos : p.sin;
      const delta = ((p.x - anchor.x) * u + (p.y - anchor.y) * v) * (scale - 1);
      const q = place(p.m, { x: p.x + delta * u, y: p.y + delta * v }, axis ? p.sx : p.sx * scale, axis ? p.sy * scale : p.sy, (p.deg * Math.PI) / 180, {
        x: 0,
        y: 0
      });
      if (!contained(q, shape)) {
        valid = false;
        break;
      }
      candidate[j] = q;
    }
    if (!valid || !ctx.champion) continue;
    const trial = ctx.verifyCoarseFast(candidate);
    if (!trial || trial.coveredRatio < ctx.champion.result.coveredRatio - 0.008 || trial.leakRatio > ctx.champion.result.leakRatio + 0.005) continue;
    const fine = verifyWhite(candidate, grid, threshold, wasm, ctx.activeCyanMode);
    if (fine && fine.best.leakRatio <= ctx.champion.result.leakRatio && fine.best.coveredRatio >= ctx.champion.result.coveredRatio) {
      ctx.publishIfBetter(candidate, fine, false, passNum, 'patch');
    }
  }
}

export function runWhiteCompactStep(ctx: WhiteSolverContext, passNum: number): boolean {
  const { control, grid, threshold, wasm } = ctx;
  const probes = Math.min(12, ctx.poses.length);
  const compactDeadline = performance.now() + 800;
  let reduced = false;
  for (let t = 0; t < probes; t++) {
    if (control.signal?.aborted) return false;
    if (t > 0 && performance.now() >= compactDeadline) break;
    const idx = t === 0 ? ctx.poses.length - 1 : t === 1 ? 0 : Math.floor(((ctx.removalCursor++ * 0.6180339887) % 1) * ctx.poses.length);
    const candidate = ctx.poses.filter((_, i) => i !== idx);
    const coarseCheck = ctx.verifyCoarseFast(candidate);
    if (!coarseCheck) continue;
    if (ctx.champion && coarseCheck.leakRatio > ctx.champion.result.leakRatio + 1e-6) continue;
    const fineCheck = verifyWhite(candidate, grid, threshold, wasm, ctx.activeCyanMode);
    if (!fineCheck) continue;
    if (ctx.publishIfBetter(candidate, fineCheck, true, passNum, 'compact')) {
      reduced = true;
      break;
    }
  }
  return reduced;
}

export function searchWhiteOutsideIn(ctx: WhiteSolverContext, pass: number, quick: boolean): void {
  const { third, offset, stride, passShape, material, spec, grid, threshold, wasm, concentrateCyan, fullCascadeRounds } = ctx;
  const seed = offset + ctx.reversePass++ * stride;
  const angle = seed % 3 === 0 ? 0 : ctx.focusAngle + seed * 2.39996323;
  const inspect = (stack: Pose[]) => {
    const checked = verifyWhite(stack, grid, threshold, wasm, ctx.activeCyanMode);
    if (checked) ctx.publishIfBetter(stack, checked, false, pass + 1, 'verify');
  };
  const run = runPinwheelCascade([], null, passShape, material, spec, ctx.cap, ctx.verifyCoarseFast, {
    outsideIn: true,
    angles: angleRing(angle, quick && !third ? 8 : 16),
    gap: spec.baseGap * (third ? [0.98, 1.05, 0.9, 1][seed % 4] : [1.32, 1.16, 1.24, 1][seed % 4]),
    blockLims:
      quick && !third
        ? [24]
        : [
            [24, 42],
            [16, 32, 60],
            [36, 64]
          ][seed % 3],
    maxRounds: quick ? 1 : fullCascadeRounds,
    leakWeight: third ? 0.55 : 0.9,
    lookaheadRounds: 0,
    deadlineMs: performance.now() + (quick ? 540 : 1100),
    verifyFine: concentrateCyan ? ctx.verifyFineBool : undefined,
    threshold,
    concentrateCyan: ctx.activeCyanMode,
    onEval: () => {
      ctx.layoutsTested++;
    },
    onRound: stack => {
      if (!ctx.champion) inspect(stack);
    },
    abortCheck: ctx.stopCascade
  });
  if (run && !quick) inspect(run.stack);
}

// A tiny pocket and a strict white threshold can leave the usual loose
// fan/trunk proposals with no valid outward growth. Try a bounded, tighter
// seed on just one worker, then resume the existing budgeted search.
export async function runTightThirdSeedStage(ctx: WhiteSolverContext): Promise<{ earlyResult: BlackFillV2Result | null } | undefined> {
  const { request, control, live, third, offset, shape, threshold, concentrateCyan, grid, material, spec, wasm, polyMean, unlimited } = ctx;
  if (
    control.strategy ||
    !live ||
    !third ||
    ctx.cap < 160 ||
    offset !== 0 ||
    !shouldUseTightThirdSeed(shape, threshold, concentrateCyan) ||
    ctx.aborted() ||
    ctx.stopped()
  ) {
    return undefined;
  }
  const leakCap = Math.max(0, request.options.maxLeakRatio ?? 0.0002);
  const minScale = resolveEffectiveMinScale(request.options.minDecoScale, shape.extent);
  const gpuFine = { grid: makeGrid(shape.polygon, shape.dumps ?? shape.dump, grid.step / 2), minScale, leakCap };
  const fineEnough = ctx.seedScreen(leakCap, minScale, gpuFine.grid);
  const publishSeed = (stack: Pose[]) => {
    const checked = verifyWhite(stack, grid, threshold, wasm, ctx.activeCyanMode);
    if (checked && checked.best.leakRatio <= leakCap) ctx.publishIfBetter(stack, checked, false, 1, 'verify');
  };
  // A near-centre pocket can keep constructing the longer seed. Leave
  // offset pockets on their original schedule; extending that search can
  // choose a larger but leakier D-shaped fan.
  const extendSeed = ctx.cap >= 320 && isNearCentralWhitePocket(shape, polyMean);
  const seed = await runThirdSeed(control.gpuSeed, [], null, shape, material, spec, Math.min(ctx.cap, 320), ctx.verifyCoarseFast, {
    outsideIn: true,
    angles: angleRing(0, 16),
    gap: 0.24,
    blockLims: [8, 16, 32, 48],
    maxRounds: 10,
    leakWeight: 10,
    lookaheadRounds: 0,
    targetGaps: true,
    threshold,
    concentrateCyan: ctx.activeCyanMode,
    verifyFine: fineEnough,
    gpuFine,
    deadlineMs: control.gpuSeed ? undefined : performance.now() + (extendSeed ? 6500 : 4500),
    abortCheck: ctx.stopCascade,
    onRound: (stack, ev) => {
      if (stack.length < 96) return;
      const previewDue = !ctx.champion || !extendSeed || (ctx.champion.result.decorations.length < 200 && stack.length >= 200);
      if (!ctx.champion || (previewDue && ev.coveredRatio >= ctx.champion.result.coveredRatio + 0.02)) publishSeed(stack);
    },
    onEval: () => {
      ctx.layoutsTested++;
    }
  });
  if (seed) publishSeed(seed.stack);
  // Angular, small central pockets benefit from growing the established
  // launchpad before repeated precision checks. Leave compact disk-like
  // pockets on the original search path. The seed is already published.
  if (seed && extendSeed && ctx.cap >= 500 && seed.stack.length >= 320 && hasNarrowWhitePocket(shape, 1.5) && !ctx.aborted() && !ctx.stopped()) {
    let anchor = seed;
    const high = ctx.cap >= 700;
    const constructionCap = unlimited ? Math.max(ctx.cap, high ? 1024 : 768) : ctx.cap;
    let misses = 0;
    for (let phase = 0; phase < (high ? 6 : 4) && constructionCap - anchor.stack.length >= 32 && !ctx.aborted() && !ctx.stopped(); phase++) {
      const grown = await runThirdSeed(
        control.gpuSeed,
        anchor.stack,
        anchor.eval,
        shape,
        material,
        spec,
        Math.min(constructionCap, anchor.stack.length + (phase === 1 ? 64 : 128)),
        ctx.verifyCoarseFast,
        {
          angles: angleRing(((phase % 2) * Math.PI) / 16 + (misses ? Math.PI / 32 : 0), 16),
          gap: misses ? 0.2 : 0.24,
          blockLims: [8, 16, 32, 48],
          maxRounds: 4,
          leakWeight: 10,
          lookaheadRounds: 0,
          targetGaps: true,
          threshold,
          concentrateCyan: ctx.activeCyanMode,
          verifyFine: fineEnough,
          gpuFine,
          deadlineMs: control.gpuSeed ? undefined : performance.now() + 3500,
          abortCheck: ctx.stopCascade,
          onEval: () => {
            ctx.layoutsTested++;
          }
        }
      );
      if (!grown || grown.stack.length <= anchor.stack.length) {
        if (!high || ++misses >= 2) break;
        continue;
      }
      misses = 0;
      if (unlimited) ctx.cap = Math.max(ctx.cap, grown.stack.length);
      if (!control.gpuSeed?.available) publishSeed(grown.stack);
      anchor = grown;
    }
    if (control.gpuSeed?.available) publishSeed(anchor.stack);
    if (control.gpuSeed && ctx.champion) return { earlyResult: ctx.aborted() ? null : ctx.champion.result };
  }
  return undefined;
}

// Only the first coarse worker tries a clean constructed seed for a
// compact-shaped pocket; preserve the other workers' independent search.
export function runRoyalCentralSeedStage(ctx: WhiteSolverContext): void {
  const { control, live, third, offset, pockets, shape, centered, material, spec, threshold, grid, wasm } = ctx;
  if (
    control.strategy ||
    !live ||
    third ||
    offset !== 0 ||
    pockets.length !== 1 ||
    !shouldTryRoyalCentralSeed(shape, ctx.cap, centered) ||
    ctx.aborted() ||
    ctx.stopped()
  ) {
    return;
  }
  const cleanCoarse = (stack: readonly Pose[]) => {
    const r = ctx.verifyCoarseFast(stack);
    return r && r.leakRatio === 0 ? r : null;
  };
  const cleanFine = ctx.seedScreen(0);
  for (const outsideIn of [false, true]) {
    if (ctx.aborted() || ctx.stopped()) break;
    const run = runPinwheelCascade([], null, shape, material, spec, 100, cleanCoarse, {
      outsideIn,
      angles: angleRing(outsideIn ? Math.PI / 6 : Math.PI / 4, 16),
      gap: spec.baseGap * 1.3,
      blockLims: [8, 16, 32],
      maxRounds: 10,
      leakWeight: 4,
      lookaheadRounds: 0,
      threshold,
      concentrateCyan: ctx.activeCyanMode,
      targetGaps: true,
      verifyFine: cleanFine,
      maxCandidateLeakRatio: 0,
      deadlineMs: performance.now() + 900,
      abortCheck: ctx.stopCascade,
      onEval: () => {
        ctx.layoutsTested++;
      }
    });
    if (!run || run.eval.coveredRatio < 0.03) continue;
    const checked = verifyWhite(run.stack, grid, threshold, wasm, ctx.activeCyanMode);
    if (!checked) continue;
    // Reuse the narrow-seed publication gate (independent 4x zero leak).
    ctx.cleanSeedActive = true;
    const accepted = ctx.publishIfBetter(run.stack, checked, false, 1, 'verify');
    ctx.cleanSeedActive = false;
    if (ctx.cleanSeedGrid) wasm?.releaseGrid(ctx.cleanSeedGrid);
    ctx.cleanSeedGrid = undefined;
    if (accepted) break;
  }
}

export function runWhitePatchPass(ctx: WhiteSolverContext, pass: number, seed: number): void {
  const { angleBases, gapSchedules, spec, passShape, material, leakWeight, concentrateCyan, threshold, grid, wasm } = ctx;
  const baseAng = angleBases[seed % angleBases.length];
  const gap = spec.baseGap * gapSchedules[seed % gapSchedules.length];
  const remB = ctx.cap - ctx.poses.length;
  const patchLims = [Math.min(remB, 14), Math.min(remB, 26), Math.min(remB, 42)].filter((l, idx, arr) => l >= 1 && arr.indexOf(l) === idx);
  const initEval = ctx.verifyCoarseFast(ctx.poses);
  const patched = runPinwheelCascade(ctx.poses, initEval, passShape, material, spec, ctx.cap, ctx.verifyCoarseFast, {
    angles: angleRing(baseAng, 16),
    gap,
    blockLims: patchLims,
    maxRounds: Math.min(16, Math.max(4, Math.ceil(remB / 10))),
    leakWeight,
    lookaheadRounds: 1,
    deadlineMs: performance.now() + Math.min(2000, Math.max(900, 600 + remB * 8)),
    verifyFine: concentrateCyan ? ctx.verifyFineBool : undefined,
    targetGaps: true,
    threshold,
    concentrateCyan: ctx.activeCyanMode,
    onEval: () => {
      ctx.layoutsTested += 1;
    },
    onRound: ctx.liveRoundReporter(pass + 1, 'patch'),
    abortCheck: ctx.stopCascade
  });
  if (patched && patched.stack.length > ctx.poses.length) {
    const fineCheck = verifyWhite(patched.stack, grid, threshold, wasm, ctx.activeCyanMode);
    if (fineCheck) {
      ctx.publishIfBetter(patched.stack, fineCheck, false, pass + 1, 'patch');
    } else if (patched.history.length > 1) {
      for (let h = patched.history.length - 2; h >= 0; h--) {
        const hCheck = verifyWhite(patched.history[h], grid, threshold, wasm, ctx.activeCyanMode);
        if (hCheck && ctx.publishIfBetter(patched.history[h], hCheck, false, pass + 1, 'patch')) {
          break;
        }
      }
    }
  }
}

function buildCoverageBases(
  ctx: WhiteSolverContext,
  pass: number,
  seed: number,
  baseAng: number,
  gap: number
): { stack: Pose[]; score: number; coveredRatio: number } | null {
  const { third, passShape, material, spec, focusAngle, penalizeColor, threshold } = ctx;
  const cap = ctx.cap;
  const bases: Pose[][] = [];
  if (!third && cap >= 48 && cap <= 240) {
    for (let k = 0; k < 12; k++) {
      bases.push(royalSpiral(passShape, material, cap, 12 * seed + k));
    }
  }
  const baseBudget = Math.max(4, Math.min(cap, Math.floor(cap * (pass === 0 ? 0.82 : 0.66 + 0.3 * ((seed * 0.381966) % 1)))));
  const angle = ((seed % 4) * Math.PI) / 2 + (seed >= 4 ? 0.28 * Math.sin(seed * 1.7) : 0);
  const flip: 1 | -1 = seed % 2 === 0 ? 1 : -1;
  const covGap = gap;
  // Human-learned polygon-contour inward-collapsing vortex shells converging on the dump zone.
  bases.push(buildContourVortex(passShape, material, spec, covGap, cap, seed, true));
  if (cap >= 40) {
    bases.push(buildContourVortex(passShape, material, spec, covGap * 0.92, baseBudget, seed + 1, true));
    if (third) {
      bases.push(buildContourVortex(passShape, material, spec, covGap, cap, seed + 2, false));
    }
  }
  const sweepCap = Math.min(cap, third ? Math.max(260, cap) : Math.max(200, Math.floor(cap * 0.88)));
  bases.push(buildRimSweep(passShape, material, spec, focusAngle, Math.min(0.44, covGap * 0.85), sweepCap, flip));
  bases.push(buildBaseSweep(passShape, material, spec, focusAngle, covGap * 1.05, sweepCap, flip));
  bases.push(buildBaseSweep(passShape, material, spec, focusAngle, covGap * 1.12, Math.min(baseBudget, sweepCap), flip === 1 ? -1 : 1));
  bases.push(buildRimSweep(passShape, material, spec, angle, Math.min(0.44, covGap * 0.85), sweepCap, flip));
  bases.push(buildRimSweep(passShape, material, spec, angle + Math.PI / 2, Math.min(0.44, covGap * 0.85), sweepCap, flip === 1 ? -1 : 1));
  bases.push(buildBaseSweep(passShape, material, spec, angle, covGap * 1.08, Math.min(baseBudget, sweepCap), flip));
  bases.push(buildBaseSweep(passShape, material, spec, angle + Math.PI / 2, covGap * 1.02, Math.min(baseBudget, sweepCap), flip === 1 ? -1 : 1));
  bases.push(buildBaseSweep(passShape, material, spec, angle, covGap * 0.96, sweepCap, flip));
  if (cap >= 20) {
    bases.push(buildMultiBandSweep(passShape, material, spec, focusAngle, seed % 2 === 0 ? 2 : 3, covGap, Math.min(baseBudget, cap)));
    bases.push(buildMultiBandSweep(passShape, material, spec, angle, seed % 2 === 0 ? 2 : 3, covGap, Math.min(baseBudget, cap)));
    bases.push(buildMultiBandSweep(passShape, material, spec, angle + Math.PI / 2, 2, covGap, Math.min(baseBudget, cap)));
  }
  bases.push(buildRingsBase(passShape, material, spec, seed, Math.min(baseBudget, cap)));

  let bestBase: { stack: Pose[]; eval: PinwheelVerifyResult; score: number } | null = null;
  for (const b of bases) {
    if (!b.length || b.length > cap) continue;
    const ev = ctx.verifyCoarseFast(b);
    if (!ev) continue;
    const sc = coarseWhiteScore(ev, penalizeColor, third);
    if (!bestBase || sc > bestBase.score) bestBase = { stack: b, eval: ev, score: sc };
  }
  if (!bestBase) return null;

  const cascaded =
    bestBase.stack.length < cap - 3
      ? runPinwheelCascade(bestBase.stack, bestBase.eval, passShape, material, spec, cap, ctx.verifyCoarseFast, {
          angles: angleRing(baseAng, 12),
          gap,
          blockLims: [16, 28],
          maxRounds: Math.min(10, Math.max(4, Math.ceil((cap - bestBase.stack.length) / 14))),
          leakWeight: third ? 0.3 : 0.5,
          lookaheadRounds: 1,
          deadlineMs: performance.now() + 900,
          targetGaps: true,
          threshold,
          concentrateCyan: ctx.activeCyanMode,
          onEval: () => {
            ctx.layoutsTested += 1;
          },
          abortCheck: ctx.stopCascade
        })
      : bestBase;
  const winner = cascaded ?? bestBase;
  return {
    stack: winner.stack,
    score: coarseWhiteScore(winner.eval, penalizeColor, third),
    coveredRatio: winner.eval.coveredRatio
  };
}

export function runWhiteConstructionPass(ctx: WhiteSolverContext, pass: number, seed: number, isFiniteRun: boolean): boolean {
  const {
    third,
    angleBases,
    gapSchedules,
    blockSchedules,
    spec,
    fullCascadeMs,
    fullCascadeRounds,
    live,
    pockets,
    contour,
    concentrateCyan,
    offset,
    stride,
    passShape,
    material,
    threshold,
    grid,
    wasm,
    leakWeight,
    penalizeColor,
    axialStart,
    fallbackCyanCap
  } = ctx;
  const cap = ctx.cap;
  const baseAng = angleBases[seed % angleBases.length];
  const gap = spec.baseGap * gapSchedules[Math.floor(seed / 2) % gapSchedules.length];
  const grouped = seed % 5 === 3 || (!third && seed % 5 === 0);
  const lims = grouped ? [16, 32, 64] : blockSchedules[seed % blockSchedules.length];
  const passCascadeMs = pass === 0 ? fullCascadeMs : Math.min(2200, Math.max(1000, 700 + cap * 4));
  const candidates: Array<{ stack: Pose[]; score: number; history?: Pose[][] }> = [];

  // 1a) Seed-trunk launched Pinwheel Safe-Sink Cascade (crucial for off-center pockets like D-shape).
  let trunkCovered = 0;
  // In live multi-pocket searches publish the independent starts early,
  // then reserve time for the global fitted contour and fine repairs.
  const earlyBranches = live && pockets.length > 1 && pass === 0 && cap >= 128 && !!contour;
  const runTrunkFirst = !earlyBranches && concentrateCyan && (pass === 0 ? offset % 2 === 0 : seed % 2 === 0);
  const builders: Array<typeof buildMultiPocketSeedTrunks> = [];
  if (pockets.length > 1) builders.push(buildMultiPocketSeedTrunks);
  if (runTrunkFirst) builders.push(buildPocketSeedTrunk);
  for (const build of builders) {
    if (ctx.stopCascade()) break;
    // Small opposing pockets need narrow anchors and a fitted rim.
    // Leave most layers for growth instead of filling the anchors first.
    const fitted = build === buildMultiPocketSeedTrunks && contour && cap >= 60;
    const budget = fitted ? Math.min(cap, pockets.length * 14) : cap;
    // Split workers between compact seeds and independent starts. With
    // one worker try independent starts first, then alternate on restarts.
    const separate = fitted && live && cap >= 128 && (stride === 1 ? pass % 2 === 0 : (offset + pass) % 3 !== 0);
    const branch = separate
      ? growPocketBranches(passShape, material, { ...spec, contour }, cap, ctx.verifyCoarseFast, {
          angles: angleRing(0, 16),
          gap: Math.min(spec.baseGap, 0.38),
          blockLims: [16, 32],
          maxRounds: 2,
          leakWeight: 1.6,
          lookaheadRounds: 0,
          threshold,
          concentrateCyan: ctx.activeCyanMode,
          verifyFine: ctx.verifyFineBool,
          abortCheck: ctx.stopCascade,
          deadlineMs: performance.now() + passCascadeMs,
          onEval: () => {
            ctx.layoutsTested++;
          }
        })
      : null;
    if (branch) {
      const checked = verifyWhite(branch.stack, grid, threshold, wasm, ctx.activeCyanMode);
      if (checked) ctx.publishIfBetter(branch.stack, checked, false, pass + 1, 'verify');
    }
    const trunk = branch ?? build(passShape, material, spec, budget, ctx.verifyCoarseFast, ctx.verifyFineBool, seed);
    if (trunk) {
      const start = branch ? ((1 + (seed % 2)) * Math.PI) / 80 : Math.PI / 32 + baseAng;
      const fromTrunk =
        trunk.stack.length < cap - 2
          ? runPinwheelCascade(trunk.stack, trunk.eval, passShape, material, fitted ? { ...spec, contour } : spec, cap, ctx.verifyCoarseFast, {
              angles: fitted ? angleRing(start, 32) : angleRing(baseAng, 16),
              gap: fitted ? Math.min(spec.baseGap, 0.32) : gap,
              blockLims: fitted ? [16, 32, 60] : lims,
              maxRounds: earlyBranches ? 5 : fullCascadeRounds,
              leakWeight: fitted ? 1.6 : leakWeight,
              lookaheadRounds: fitted ? 0 : 2,
              deadlineMs: fitted && isFiniteRun ? undefined : performance.now() + (fitted ? 3 : 1) * passCascadeMs,
              verifyFine: ctx.verifyFineBool,
              targetGaps: false,
              threshold,
              concentrateCyan: ctx.activeCyanMode,
              onEval: () => {
                ctx.layoutsTested += 1;
              },
              onRound: ctx.liveRoundReporter(pass + 1, 'verify'),
              abortCheck: ctx.stopCascade
            })
          : null;
      const winner = fromTrunk ?? trunk;
      // Publish the completed multi-pocket result before the next search
      // starts. The throttled progress callback can miss the last round.
      if (live && fitted) {
        const checked = verifyWhite(winner.stack, grid, threshold, wasm, ctx.activeCyanMode);
        if (checked) ctx.publishIfBetter(winner.stack, checked, false, pass + 1, 'verify');
      }
      trunkCovered = Math.max(trunkCovered, winner.eval.coveredRatio);
      candidates.push({
        stack: winner.stack,
        score: coarseWhiteScore(winner.eval, penalizeColor, third),
        history: fromTrunk?.history
      });
    }
  }

  // 2) Full-polygon bases (Contour Vortex + Focus/Axis Sweeps) + Cascade (coverage / royal).
  let baseCovered = 0;
  if (!concentrateCyan) {
    const baseWinner = buildCoverageBases(ctx, pass, seed, baseAng, gap);
    if (baseWinner) {
      baseCovered = baseWinner.coveredRatio;
      candidates.push({ stack: baseWinner.stack, score: baseWinner.score });
    }
  }

  // 1b) Pure Pinwheel Safe-Sink Cascade starting strictly from the orange dump zone.
  const multiStart = pockets.length > 1 && pass === 0 && concentrateCyan && cap >= 60;
  const tryRim = contour && (multiStart || (seed % 3 !== 2 && cap >= 16 && !(axialStart && pass === 0)));
  const runPurePinwheel = concentrateCyan ? !runTrunkFirst || trunkCovered < 0.35 : !third || baseCovered < 0.65;
  for (const fitRim of [true, false]) {
    if (!fitRim && earlyBranches && candidates.some(c => c.score > 0.65)) continue;
    if (fitRim ? !tryRim : !runPurePinwheel || (pockets.length === 1 && tryRim && candidates.length)) continue;
    if (ctx.aborted()) return false;
    const pocketRim = multiStart && fitRim;
    const pwDeadline = !concentrateCyan && third ? 2400 : passCascadeMs;
    const runSpec =
      fitRim && contour
        ? {
            ...spec,
            contour,
            effectiveLen: seed % 6 === 4 ? Math.max(1, contour.height - 2) : spec.effectiveLen,
            taper: [0.014, 0.012, 0.016][Math.floor(seed / 3) % 3]
          }
        : third && grouped
          ? { ...spec, taper: 0.016 }
          : spec;
    const runGap = fitRim
      ? Math.min(spec.baseGap, [0.38, 0.36, 0.4, 0.42][Math.floor(seed / 6) % 4])
      : !third && grouped
        ? Math.min(0.7, spec.baseGap * (seed % 2 ? 1.16 : 1.35))
        : gap;
    const startAngle = fitRim && (seed % 3 === 0 || seed % 6 === 4) ? 0 : baseAng;
    const schedule = pocketRim
      ? {
          angles: angleRing(Math.PI / 24, 16),
          gap: Math.min(spec.baseGap, 0.32),
          blockLims: [16, 32, 60],
          leakWeight,
          lookaheadRounds: 0
        }
      : {
          angles: angleRing(startAngle, 16),
          gap: cap <= 50 ? runGap * 0.85 : runGap,
          blockLims: fitRim ? [16, 28, 44] : cap <= 50 ? [Math.min(cap, 18), Math.min(cap, 28)] : lims,
          leakWeight: fitRim ? 1 : leakWeight,
          lookaheadRounds: fitRim ? 1 : 2
        };
    const cascadeSpec = pocketRim && contour ? { ...spec, contour } : runSpec;
    const pinwheel = runPinwheelCascade([], null, passShape, material, cascadeSpec, cap, ctx.verifyCoarseFast, {
      ...schedule,
      seedPerPocket: pockets.length > 1,
      maxRounds: fullCascadeRounds,
      deadlineMs: performance.now() + (pocketRim ? (earlyBranches ? 3 : 2) * pwDeadline : pwDeadline),
      verifyFine: concentrateCyan ? ctx.verifyFineBool : undefined,
      targetGaps: false,
      threshold,
      concentrateCyan: ctx.activeCyanMode,
      onEval: () => {
        ctx.layoutsTested += 1;
      },
      onRound: ctx.liveRoundReporter(pass + 1, 'verify'),
      abortCheck: ctx.stopCascade
    });
    if (pinwheel) {
      candidates.push({
        stack: pinwheel.stack,
        score: coarseWhiteScore(pinwheel.eval, penalizeColor, third),
        history: pinwheel.history
      });
    }
  }

  if (pockets.length > 1 && pass === 0 && concentrateCyan && !ctx.stopped()) searchWhiteOutsideIn(ctx, pass, false);
  candidates.sort((a, b) => b.score - a.score);
  for (const cand of candidates) {
    const fineCheck = verifyWhite(cand.stack, grid, threshold, wasm, ctx.activeCyanMode);
    if (fineCheck) {
      ctx.publishIfBetter(cand.stack, fineCheck, false, pass + 1, 'verify');
      continue;
    }
    // If the final cascade round tripped a fine-grid cyan spike, walk back to the deepest valid round.
    if (cand.history) {
      let found = false;
      for (let h = cand.history.length - 2; h >= 0; h--) {
        const hCheck = verifyWhite(cand.history[h], grid, threshold, wasm, ctx.activeCyanMode);
        if (hCheck) {
          ctx.publishIfBetter(cand.history[h], hCheck, false, pass + 1, 'verify');
          found = true;
          break;
        }
      }
      if (found) break;
    }
  }
  // Automatic fallback ONLY for extreme tiny-dump shapes where strict cyan=36 yielded zero valid solutions.
  if (!ctx.champion && concentrateCyan && ctx.activeCyanMode === 1) {
    ctx.activeCyanMode = fallbackCyanCap;
  }
  return true;
}

export function runWhiteBudgetRepairStage(ctx: WhiteSolverContext, pass: number, seed: number): void {
  const { passShape, grid, spec, contour, threshold, wasm, control, request } = ctx;
  const deadline = performance.now() + 620;
  const done = () => ctx.stopCascade() || performance.now() >= deadline;
  for (let i = 0; i < 8 && !done() && ctx.champion; i++) {
    const before: Verified = ctx.champion;
    repairWhiteBudget(ctx.poses, passShape, grid, before.mask, { ...spec, contour }, threshold, ctx.cap, seed * 11 + i, done, (trial, kind) => {
      if (!trial.length || trial.length > ctx.cap || done()) return false;
      ctx.layoutsTested++;
      const checked = verifyWhite(trial, grid, threshold, wasm, ctx.activeCyanMode);
      if (!checked) return false;
      const recycle = kind === 'recycle';
      if (
        !recycle &&
        (checked.best.coveredRatio <= before.result.coveredRatio ||
          checked.best.leakSamples > before.result.leakSamples ||
          checked.best.largestLeakArea > before.result.largestLeakArea)
      )
        return false;
      const accepted = ctx.publishIfBetter(trial, checked, recycle, pass + 1, recycle ? 'compact' : 'patch');
      if (accepted) control.onWhiteRepair?.(kind);
      return accepted;
    });
    if (ctx.champion === before || ctx.champion.result.coveredRatio >= request.options.targetCoverage) break;
  }
}

export function runMultiPocketExtensionStage(ctx: WhiteSolverContext, pass: number): void {
  const { shape, grid, spec, contour, threshold, wasm, control, request } = ctx;
  // A replacement can expose another useful pocket. Recompute the
  // mask and removal order after each gain, within one time slice.
  const deadline = performance.now() + 6500;
  for (let round = 0; round < 3 && performance.now() < deadline && !ctx.stopCascade() && ctx.champion; round++) {
    const before: Verified = ctx.champion;
    pocketExtensions(
      ctx.poses,
      shape,
      grid,
      before.mask,
      { ...spec, contour },
      ctx.cap,
      threshold,
      () => ctx.stopCascade() || performance.now() >= deadline,
      run => {
        ctx.layoutsTested++;
        return ctx.verifyFineBool(run);
      },
      trial => {
        ctx.layoutsTested++;
        const fine = verifyWhite(trial, grid, threshold, wasm, ctx.activeCyanMode);
        if (
          !fine ||
          fine.best.coveredRatio <= before.result.coveredRatio ||
          fine.best.leakSamples > before.result.leakSamples ||
          fine.best.largestLeakArea > before.result.largestLeakArea ||
          fine.best.spillSamples
        )
          return false;
        if (!ctx.publishIfBetter(trial, fine, false, pass + 1, 'patch')) return false;
        control.onWhiteRepair?.('branch');
        return true;
      }
    );
    if (before === ctx.champion || ctx.champion.result.coveredRatio >= request.options.targetCoverage) break;
  }
}
