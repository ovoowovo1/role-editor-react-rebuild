import { layer } from './compositor';
import { describe as describeMaterial } from './materialGeometry';
import { lossless, type Verified } from './qualityValidator';
import { analyzeShape, makeGrid } from './shapeAnalysis';
import { type BlackFillV2Result, type FillRequest, type Grid, type Pose, WHITE_WORKING_BUDGET, WHITE_WORKING_BUDGET_STEP } from './types';
import { ensureBlackFillWasm } from './wasmKernel';
import {
  hasNarrowWhitePocket,
  isTightAngularThirdPocket,
  measureWhiteContour,
  type PinwheelVerifyResult,
  whitePolygonMean,
  whiteSpec
} from './whiteFillGeometry';
import {
  refineWhiteRuns,
  refineWhiteSpiral,
  runMultiPocketExtensionStage,
  runRoyalCentralSeedStage,
  runTightThirdSeedStage,
  runWhiteBudgetRepairStage,
  runWhiteCompactStep,
  runWhiteConstructionPass,
  runWhitePatchPass,
  searchWhiteOutsideIn,
  type WhiteSolveControl,
  type WhiteSolverContext
} from './whiteSolverStages';
import { classifyWhiteReplacement, coarseWhiteScore, verifyWhite, verifyWhiteTs, type WhiteVerification, whiteScore } from './whiteVerify';

export async function solveWhiteFill(request: FillRequest, control: WhiteSolveControl) {
  const start = performance.now();
  const third = request.whiteCamp === 'third';
  if (!third && request.whiteCamp !== 'royal') return null;
  const part = request.parts.find(p => p.code === (third ? 'third_deco_45' : 'royal_deco_47'));
  const shape = analyzeShape(request.draft, request.options.positionRange);
  if (!part || !shape) return null;
  const material = describeMaterial(part, request, 0);
  if (!material?.hull.length) return null;

  const unlimited = request.options.maxLayerCount === undefined && request.options.preferredLayerCount === Infinity;
  const concentrateCyan = third && request.options.concentrateCyan !== false;
  const offset = control.offset ?? request.searchOffset ?? 0;
  // Give the first live lane a clean core for the outward wave. An almost
  // white seed with translucent cyan seams cannot safely hide the next row.
  // Other lanes and final precision verification use the requested threshold.
  const buildCleanCore =
    third &&
    (unlimited || (request.options.maxLayerCount ?? request.options.preferredLayerCount) >= 900) &&
    request.mode === 'search' &&
    offset === 0 &&
    isTightAngularThirdPocket(shape, 4, concentrateCyan);
  const threshold = buildCleanCore ? Math.min(4, request.options.blackThreshold) : request.options.blackThreshold;
  const spec = whiteSpec(third, threshold);
  const grid = makeGrid(shape.polygon, shape.dumps ?? shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const wasm = await ensureBlackFillWasm();
  // Construction routines need a finite working capacity even in an unlimited session.
  let initialCap = unlimited ? WHITE_WORKING_BUDGET : Math.floor(request.options.maxLayerCount ?? request.options.preferredLayerCount);
  if (!Number.isSafeInteger(initialCap) || initialCap < 1) return null;

  const passes = request.options.passes ?? (request.mode === 'search' ? Infinity : 1);
  // An unlimited angular Third pocket benefits from the same construction
  // room as high-cap finite search. No finite layer limit is changed.
  if (unlimited && third && isTightAngularThirdPocket(shape, threshold, concentrateCyan)) {
    initialCap = Math.max(initialCap, 900);
  }
  const contour = concentrateCyan ? measureWhiteContour(material, threshold) : undefined;
  const fallbackCyanCap = Math.max(64, Math.round(threshold * 4));
  const penalizeColor = third ? concentrateCyan : true;
  const stride = Math.max(1, control.stride ?? request.searchStride ?? 1);

  const coarseMask = new Uint8Array(shape.grid.zone.length);
  const coarseCells = new Uint8Array(shape.grid.zone.length);
  const fineMaskScratch = new Uint8Array(grid.zone.length);
  const fineCellsScratch = new Uint8Array(grid.zone.length);
  let lastUpdate = -Infinity;
  let stopRequested = false;

  const polyMean = whitePolygonMean(shape.polygon);
  const { x: polyCx, y: polyCy } = polyMean;
  const pockets = shape.foci?.length ? shape.foci : [shape];
  // Keep the straight sweep in the mix for thin Third strips. Royal's
  // orange tips are better hidden by planning those strips outside-in.
  const centered = Math.hypot(shape.focus.x - polyCx, shape.focus.y - polyCy) < shape.radius;
  const thin = shape.grid.total * shape.grid.step ** 2 < 0.4 * shape.extent ** 2;
  const live = request.mode === 'search' && initialCap >= 16 && (concentrateCyan || !third);
  const preferOutsideIn = centered && (third ? !thin : thin);
  const startingStrategy = control.strategy ?? (!live ? 'A' : preferOutsideIn ? 'B' : 'C');
  const startingCap = initialCap;
  let trySmallRoyalSeed = !control.strategy && live && !third && !centered && pockets.length === 1 && initialCap >= 200 && hasNarrowWhitePocket(shape);
  const axialStart =
    centered &&
    shape.polygon.every((p, i) => {
      const q = shape.polygon[(i + 1) % shape.polygon.length];
      return Math.abs(p.x - q.x) < 1e-6 || Math.abs(p.y - q.y) < 1e-6;
    });

  const screens = new Set<Grid>();
  const ctx: WhiteSolverContext = {
    request,
    control,
    third,
    shape,
    material,
    unlimited,
    concentrateCyan,
    offset,
    stride,
    threshold,
    spec,
    grid,
    wasm,
    contour,
    fallbackCyanCap,
    penalizeColor,
    gapSchedules: concentrateCyan ? [0.98, 0.9, 1.04, 0.84, 1.09, 0.97] : third ? [0.98, 0.9, 1.04, 0.84] : [1.0, 1.08, 0.92, 1.15],
    blockSchedules: [
      [24, 42],
      [18, 32, 48],
      [20, 36],
      [26, 46]
    ],
    angleBases: [0, Math.PI / 12, Math.PI / 6, Math.PI / 4],
    leakWeight: third ? (concentrateCyan ? 0.55 : 0.22) : 0.42,
    fullCascadeRounds: Math.min(26, Math.max(8, Math.ceil(initialCap / 12))),
    fullCascadeMs: Math.min(4200, Math.max(1400, 1000 + initialCap * 10)),
    polyMean,
    pockets,
    centered,
    live,
    axialStart,

    cap: initialCap,
    // Start with strict tolerance-linked cyan limit (36 at threshold=16); relax ONLY if extreme tiny dump finds 0 solutions.
    activeCyanMode: concentrateCyan ? 1 : 0,
    layoutsTested: 0,
    champion: undefined,
    poses: [],
    bestScore: -Infinity,
    passShape: shape,
    focusAngle: 0,
    strategy: startingStrategy,
    cleanSeedActive: false,
    cleanSeedGrid: undefined,
    removalCursor: 0,
    spiralIndex: 0,
    slideIndex: 0,
    stretchIndex: 0,
    refineIndex: 0,
    reversePass: 0,

    aborted: () => Boolean(control.signal?.aborted),
    // Stop is terminal. During a cascade, preserve the first preview before
    // polling again. Explicit cancellation still interrupts immediately.
    stopped: () => (stopRequested ||= !!control.stop?.()),
    stopCascade: () => ctx.aborted() || (!!ctx.champion && ctx.stopped()),

    verifyFineBool: (stack: readonly Pose[]): boolean => {
      if (!stack.length) return false;
      if (wasm) {
        return wasm.validateWhiteStack(stack, grid, threshold, ctx.activeCyanMode, fineMaskScratch, fineCellsScratch) !== null;
      }
      return verifyWhiteTs(stack, grid, threshold, ctx.activeCyanMode) !== null;
    },

    verifyCoarseFast: (stack: readonly Pose[]): PinwheelVerifyResult | null => {
      if (!stack.length) return null;
      ctx.layoutsTested++;
      if (wasm) {
        const m = wasm.validateWhiteStack(stack, shape.grid, threshold, ctx.activeCyanMode, coarseMask, coarseCells);
        if (!m) return null;
        return {
          coveredRatio: m.coveredRatio,
          leakRatio: m.leakRatio,
          mask: coarseMask.slice(),
          cells: coarseCells.slice()
        };
      }
      const v = verifyWhiteTs(stack, shape.grid, threshold, ctx.activeCyanMode);
      if (!v) return null;
      return {
        coveredRatio: v.best.coveredRatio,
        leakRatio: v.best.leakRatio,
        mask: v.mask,
        cells: v.diagnostic.cells
      };
    },

    publishIfBetter: (stack: Pose[], checked: WhiteVerification, forceFewer: boolean, passNum: number, phase: 'verify' | 'patch' | 'compact') => {
      const score =
        whiteScore(checked.best, shape.extent, ctx.cap, penalizeColor, third) -
        (ctx.strategy === 'C' && !third ? 10 * Math.max(0, checked.best.leakRatio - 0.008) : 0);
      const { gain, fewer } = classifyWhiteReplacement(ctx.champion?.result, checked.best, {
        forceFewer,
        third,
        live,
        phase,
        singlePocket: pockets.length === 1,
        previousCount: ctx.poses.length,
        nextCount: stack.length,
        previousScore: ctx.bestScore,
        score
      });
      if (!fewer && !gain && score <= ctx.bestScore) return false;
      if (ctx.cleanSeedActive) {
        // Never expose a coloured warm-up layout as the first preview.
        // A separate 4x screen catches thin leaks missed by the normal grid;
        // the precision worker retains its independent 8x acceptance.
        if (checked.best.leakSamples) return false;
        ctx.cleanSeedGrid ??= makeGrid(shape.polygon, shape.dumps ?? shape.dump, grid.step / 4);
        const fineSeed = verifyWhite(stack, ctx.cleanSeedGrid, threshold, wasm, ctx.activeCyanMode);
        if (!fineSeed || fineSeed.best.leakSamples || fineSeed.best.spillSamples) return false;
      }
      const result: BlackFillV2Result = {
        ...checked.best,
        decorations: stack.slice().reverse().map(layer)
      };
      const next: Verified = { result, grid, mask: checked.mask };
      if (fewer && (!ctx.champion || !lossless(ctx.champion, next))) return false;
      if (fewer && ctx.champion) result.originalLayerCount = ctx.champion.result.originalLayerCount;
      ctx.bestScore = score;
      ctx.poses = stack;
      ctx.champion = next;
      const elapsedMs = performance.now() - start;
      lastUpdate = elapsedMs;
      control.onProgress?.({
        phase,
        layouts: ctx.layoutsTested,
        pass: passNum,
        elapsedMs,
        best: result,
        diagnostic: checked.diagnostic
      });
      return true;
    },

    liveRoundReporter: (passNum: number, phase: 'verify' | 'patch') => {
      let lastLive = performance.now();
      return (stack: Pose[], ev: PinwheelVerifyResult) => {
        const now = performance.now();
        if (now - lastLive < 850) return;
        if (ctx.champion && coarseWhiteScore(ev, penalizeColor, third) <= ctx.bestScore * 0.95) return;
        const fineCheck = verifyWhite(stack, grid, threshold, wasm, ctx.activeCyanMode);
        if (fineCheck) {
          ctx.publishIfBetter(stack, fineCheck, false, passNum, phase);
        }
        lastLive = performance.now();
      };
    },

    seedScreen: (leakCap: number, minScale = 0, screen: Grid = makeGrid(shape.polygon, shape.dumps ?? shape.dump, grid.step / 2)) => {
      screens.add(screen);
      const mask = new Uint8Array(screen.zone.length);
      const cells = new Uint8Array(screen.zone.length);
      return (stack: readonly Pose[]) => {
        if (minScale > 0 && stack.some(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) < minScale)) return false;
        if (wasm) {
          const r = wasm.validateWhiteStack(stack, screen, threshold, ctx.activeCyanMode, mask, cells);
          return !!r && r.leakRatio <= leakCap && !r.spillSamples;
        }
        const r = verifyWhiteTs(stack, screen, threshold, ctx.activeCyanMode);
        return !!r && r.best.leakRatio <= leakCap && !r.best.spillSamples;
      };
    }
  };

  try {
    const tightSeed = await runTightThirdSeedStage(ctx);
    if (tightSeed) return tightSeed.earlyResult;

    runRoyalCentralSeedStage(ctx);

    for (let pass = 0; pass < passes; pass++) {
      if (control.signal?.aborted) return null;
      if (ctx.stopped()) break;

      // Only the first private construction is limited; the configured
      // hard cap and the original live strategy resume on the next pass.
      if (trySmallRoyalSeed && pass === 0) {
        ctx.cleanSeedActive = true;
        ctx.cap = 80;
        ctx.strategy = 'A';
      }
      if (unlimited && (ctx.poses.length >= ctx.cap - 16 || (pass > 0 && pass % 6 === 0))) {
        ctx.cap += WHITE_WORKING_BUDGET_STEP;
      }
      const seed = offset + pass * stride;
      // A worker stride may be divisible by the pocket count.
      const active = pockets[(offset + pass) % pockets.length];
      ctx.passShape = pockets.length > 1 ? { ...shape, focus: active.focus, radius: active.radius } : shape;
      ctx.focusAngle = Math.atan2(ctx.passShape.focus.y - polyCy, ctx.passShape.focus.x - polyCx);
      const isFiniteRun = Number.isFinite(passes);
      if (!control.strategy && ctx.strategy === 'B' && pass >= 2 && !ctx.champion) ctx.strategy = 'C';
      if (ctx.strategy === 'C' && pass === 0 && pockets.length === 1 && !ctx.champion) searchWhiteOutsideIn(ctx, pass, true);

      // Near the limit, spend several passes expanding and recycling the
      // current layout before paying for another independent construction.
      const nearLimit = !isFiniteRun && ctx.champion && ctx.poses.length >= ctx.cap * 0.96 && ctx.champion.result.coveredRatio < request.options.targetCoverage;
      const doCompact =
        !!ctx.champion &&
        ctx.poses.length > 1 &&
        ((nearLimit && pass % 6 === 1) ||
          (isFiniteRun && passes >= 4 && (pass === passes - 1 || (pass >= 2 && pass % 2 === 0))) ||
          (!isFiniteRun && ((pass >= 4 && pass % 5 === 4) || (ctx.poses.length >= ctx.cap - 1 && pass % 3 === 2))));
      const doPatch = !doCompact && !!ctx.champion && ctx.poses.length < ctx.cap && pass % 3 !== 0;

      if (doCompact && !isFiniteRun && (refineWhiteSpiral(ctx, pass + 1) || refineWhiteRuns(ctx, pass + 1))) break;
      if (doCompact) {
        const reduced = runWhiteCompactStep(ctx, pass + 1);
        if (!reduced) {
          const elapsedMs = performance.now() - start;
          if (elapsedMs - lastUpdate > 300) {
            control.onProgress?.({
              phase: 'compact',
              layouts: ctx.layoutsTested,
              pass: pass + 1,
              elapsedMs,
              best: ctx.champion?.result ?? null
            });
            lastUpdate = elapsedMs;
          }
        }
      } else if ((ctx.strategy === 'B' && (pockets.length === 1 || pass % 2 === 1)) || (ctx.strategy === 'C' && pass % 4 === 1)) {
        searchWhiteOutsideIn(ctx, pass, false);
      } else if (doPatch) {
        runWhitePatchPass(ctx, pass, seed);
      } else {
        if (!runWhiteConstructionPass(ctx, pass, seed, isFiniteRun)) return null;
      }

      if (
        ctx.champion &&
        ctx.champion.result.coveredRatio < request.options.targetCoverage &&
        (doCompact || doPatch || (pass > 0 && ctx.poses.length >= ctx.cap) || (pass === 0 && !isFiniteRun))
      ) {
        runWhiteBudgetRepairStage(ctx, pass, seed);
      }

      if (
        ctx.champion &&
        pockets.length > 1 &&
        contour &&
        pass >= 2 &&
        pass % 3 === 2 &&
        ctx.champion.result.coveredRatio < request.options.targetCoverage &&
        !ctx.stopCascade()
      ) {
        runMultiPocketExtensionStage(ctx, pass);
      }

      if (ctx.cleanSeedActive) {
        ctx.cleanSeedActive = false;
        trySmallRoyalSeed = false;
        if (ctx.cleanSeedGrid) wasm?.releaseGrid(ctx.cleanSeedGrid);
        ctx.cleanSeedGrid = undefined;
        ctx.cap = startingCap;
        ctx.strategy = startingStrategy;
        if (!ctx.champion) {
          // A rejected warm-up must not skip the ordinary first pass.
          pass--;
          continue;
        }
        ctx.bestScore =
          whiteScore(ctx.champion.result, shape.extent, ctx.cap, penalizeColor, third) -
          (ctx.strategy === 'C' ? 10 * Math.max(0, ctx.champion.result.leakRatio - 0.008) : 0);
      }
      const elapsedMs = performance.now() - start;
      if (elapsedMs - lastUpdate > 300) {
        control.onProgress?.({
          phase: doCompact ? 'compact' : doPatch ? 'patch' : 'verify',
          layouts: ctx.layoutsTested,
          pass: pass + 1,
          elapsedMs,
          best: ctx.champion?.result ?? null
        });
        lastUpdate = elapsedMs;
      }
      if (!ctx.champion && isFiniteRun && pass >= 11) break;
      if (pass + 1 < passes) await new Promise(resolve => setTimeout(resolve, 0));
    }

    return control.signal?.aborted ? null : (ctx.champion?.result ?? null);
  } finally {
    for (const screen of screens) wasm?.releaseGrid(screen);
    if (ctx.cleanSeedGrid) wasm?.releaseGrid(ctx.cleanSeedGrid);
    wasm?.releaseGrid(grid);
    wasm?.releaseGrid(shape.grid);
  }
}
