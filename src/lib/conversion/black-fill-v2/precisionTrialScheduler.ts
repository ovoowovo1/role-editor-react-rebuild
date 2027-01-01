import { createWhiteBoundaryGrowth } from './whiteBoundaryGrowth';
import { createThirdFrontier } from './thirdFrontier';
import { growThirdWave } from './thirdWave';
import { ThirdBackend } from './thirdGpu';
import { royalScore, refineRoyal } from './royalOptimize';
import { pruneThird } from './thirdPrune';
import { solveWhiteFill } from './whiteFill';
import { createWhiteOpacityPruner } from './whiteBudget';
import {
  canRefineResumedBlackBudget,
  canReuseIndependentBudgetRefinement,
  canUseAnchoredBudgetRefinement,
  createBudgetRefiner
} from './budgetRefinement';
import {
  createDirectedWhiteGrowth,
  createRoyalDirectedWhiteGrowth,
  createRoyalWhiteReallocation,
  createWhiteFringeBatch,
  createWhiteFringeExchange,
  createWhiteRunRefinement,
  whitePatchSearch
} from './whitePrecision';
import { fringeCandidates, opaqueSeamRepairs, reinforce } from './fringeRepair';
import { bandSearch, rimFinisher } from './edgeBands';
import { gapMap, propose } from './adaptiveFill';
import { buildFineOptShape } from './cleanRebuild';
import {
  createCompactor,
  createCoverageBandReplacement,
  createCoveragePruner,
  createFineCoveragePruner,
  createWeakWhitePruner,
  pruneZeroCoverageRun
} from './compaction';
import type { Checked, createVerifier } from './precision';
import { restoreSeedStack } from './solver';
import type { FillRequest, Material, Pose, PrecisionStats, Shape } from './types';

type Verifier = ReturnType<typeof createVerifier>;
type Compactor = ReturnType<typeof createCompactor>;

export interface LocalTrialResult {
  stack: Pose[] | null;
  viaPropose: boolean;
  coveragePrune?: boolean;
  strictCoverageTrial?: boolean;
  whiteRunTrial?: boolean;
  whiteGrowthTrial?: boolean;
  weakWhiteTrial?: boolean;
}

export interface LocalTrialSchedulerOptions {
  request: FillRequest;
  shape: Shape;
  pool: Material[];
  verifier: Verifier;
  compactor: Compactor;
  stats: PrecisionStats;
  isWhite: boolean;
  royalWhite: boolean;
  hasResume: boolean;
  tightThirdSeed: boolean;
  tightCentralGrowth: boolean;
  angularHighGrowth: boolean;
  thirdWaveLimit: number;
  blackThreshold: number;
  cyanLimit: number;
  effectiveMinScale: number;
  maxLayerCount: number;
  maxLeakRatio: number;
  minLayerGainCells: number;
  rankForCoverage(checked: Checked): ReturnType<Verifier['rankRedundancy']>;
  getCompactMaxDropRatio(): number;
  getCells(): Uint8Array;
  getGaps(): ReturnType<typeof gapMap>[];
  isModeChanged(): boolean;
  thirdCheckpoint(): Promise<boolean>;
  sharedBackend?: ThirdBackend;
}

export function createLocalTrialScheduler(opts: LocalTrialSchedulerOptions) {
  const {
    request,
    shape,
    pool,
    verifier,
    compactor,
    stats,
    isWhite,
    royalWhite,
    hasResume,
    tightThirdSeed,
    tightCentralGrowth,
    angularHighGrowth,
    thirdWaveLimit,
    blackThreshold,
    cyanLimit,
    effectiveMinScale,
    maxLayerCount,
    maxLeakRatio,
    minLayerGainCells,
    rankForCoverage
  } = opts;

  const whitePatch = isWhite
    ? whitePatchSearch(
        shape,
        pool,
        verifier.grid,
        blackThreshold,
        cyanLimit,
        effectiveMinScale,
        maxLayerCount,
        request.whiteCamp === 'third',
        maxLeakRatio
      )
    : null;
  const frontier =
    request.whiteCamp === 'third'
      ? createThirdFrontier(shape, verifier.grid, blackThreshold, cyanLimit, maxLayerCount)
      : null;
  const growWhite = royalWhite ? createRoyalDirectedWhiteGrowth : createDirectedWhiteGrowth;
  const whiteGrowth = isWhite
    ? growWhite(shape, pool[0], blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount, maxLeakRatio)
    : null;
  const whiteBoundaryGrowth =
    angularHighGrowth && pool[0]
      ? createWhiteBoundaryGrowth(shape, pool[0], blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount, maxLeakRatio)
      : null;
  const whiteRefinement = isWhite
    ? createWhiteRunRefinement(shape, request.whiteCamp === 'third', blackThreshold, cyanLimit, effectiveMinScale)
    : null;
  const bandsFor = isWhite
    ? null
    : bandSearch(shape, pool, verifier.grid, false, blackThreshold, effectiveMinScale, minLayerGainCells);
  const finishFor = isWhite
    ? null
    : rimFinisher(shape, pool, verifier.grid, false, blackThreshold, cyanLimit, effectiveMinScale, minLayerGainCells);
  const royalReallocate =
    royalWhite && hasResume && Number.isFinite(maxLayerCount) && maxLayerCount >= 160
      ? createRoyalWhiteReallocation(shape, pool[0], blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount)
      : null;
  const pruneForCoverage = createCoveragePruner(rankForCoverage);
  const weakWhitePrune = royalWhite ? createWeakWhitePruner(rankForCoverage) : null;
  const opacityPrune = royalWhite ? createWhiteOpacityPruner(shape.grid, rankForCoverage) : null;
  const thirdCompactBatch = isWhite && !royalWhite ? createCoveragePruner(rankForCoverage, 4) : null;
  const fineThirdCompactBatch = thirdCompactBatch
    ? createFineCoveragePruner(rankForCoverage, verifier.rankCandidateRedundancy)
    : null;
  const fringeBatch =
    isWhite && !royalWhite && maxLayerCount >= 300 ? createWhiteFringeBatch(verifier.grid, blackThreshold) : null;
  const whiteExchange = isWhite ? createWhiteFringeExchange(verifier.grid, blackThreshold, rankForCoverage) : null;
  const bandReplacement = isWhite
    ? null
    : createCoverageBandReplacement(
        rankForCoverage,
        bandSearch(shape, pool, verifier.grid, false, blackThreshold, effectiveMinScale, minLayerGainCells)
      );

  const compactState = {
    lastTightSeedPrune: undefined as Checked | undefined,
    tightWidePruneSource: undefined as Checked | undefined,
    tightWidePruneStep: 0,
    lastCompactSuccessSeed: 0,
    lastThirdCompactBatchSeed: -Infinity,
    lastOpacityPruneSeed: -Infinity,
    triedThirdRebuild: false,
    triedThirdPrune: false
  };
  const whiteState = {
    lastBoundaryGrowthSeed: -Infinity,
    growthTurn: 0,
    growthRetry: undefined as { current: Checked; rejected: Pose[] } | undefined,
    cleanupTurn: 0,
    lastSevereCleanupSeed: -Infinity,
    lastFringeBatchSeed: -Infinity,
    lastCoverageSeed: 0,
    consecutiveGrowth: 0,
    continueGrowth: false,
    polishedRoyal: false,
    waveRound: 0,
    nextWaveSeed: 0
  };
  const blackState = {
    fringeRound: 0,
    opaqueRound: 0,
    budgetRefiner: undefined as ReturnType<typeof createBudgetRefiner> | undefined
  };

  const canRetryWhiteGrowth = (current: Checked) =>
    isWhite && !royalWhite && current.result.coveredRatio >= 0.6 && current.result.leakSamples === 0;
  const tightBlackBudget = (current: Checked) =>
    !isWhite && maxLayerCount <= 64 && current.stack.length === maxLayerCount && current.result.coveredRatio < 0.9;
  const highFullBlackBudget = (current: Checked) =>
    canRefineResumedBlackBudget(request, hasResume, current.stack.length, current.result.coveredRatio);

  async function nextCompactTrial(current: Checked, seed: number): Promise<LocalTrialResult> {
    const stack = current.stack;
    const compactMaxDropRatio = opts.getCompactMaxDropRatio();

    if (frontier && current.result.coveredRatio >= 0.99 && stack.length > 1) {
      if (!compactState.triedThirdRebuild && stack.length > 900) {
        compactState.triedThirdRebuild = true;
        const limit = Math.min(stack.length - 1, thirdWaveLimit);
        const core = await solveWhiteFill(
          {
            ...request,
            mode: 'search',
            searchOffset: 0,
            searchStride: 1,
            options: { ...request.options, passes: 1, precisionSearch: false }
          },
          { stop: () => opts.isModeChanged() }
        );
        if (opts.isModeChanged()) return { stack: null, viaPropose: false };
        if (core && core.decorations.length < limit) {
          const base = restoreSeedStack(core.decorations, pool, request);
          if (base.length) {
            const trial = await growThirdWave(
              shape,
              verifier.grid,
              pool[0],
              base,
              effectiveMinScale,
              limit,
              opts.thirdCheckpoint
            );
            if (trial) return { stack: trial, viaPropose: false, coveragePrune: true };
          }
        }
      }
      if (!compactState.triedThirdPrune) {
        compactState.triedThirdPrune = true;
        const trial = await pruneThird(stack, verifier.grid, opts.thirdCheckpoint);
        if (trial) return { stack: trial, viaPropose: false, coveragePrune: true };
      }
    }

    if (tightCentralGrowth && compactMaxDropRatio <= 0 && stack.length >= 500 && current.result.coveredRatio >= 0.65) {
      if (compactState.tightWidePruneSource !== current) {
        compactState.tightWidePruneSource = current;
        compactState.tightWidePruneStep = 0;
      }
      if (compactState.tightWidePruneStep < 2) {
        const batch = compactState.tightWidePruneStep++ === 0 ? 10 : 8;
        const trial = pruneZeroCoverageRun(current, rankForCoverage(current), batch);
        if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
        compactState.tightWidePruneStep = 2;
      }
    }
    if (tightThirdSeed && compactMaxDropRatio <= 0 && stack.length >= 160 && compactState.lastTightSeedPrune !== current) {
      compactState.lastTightSeedPrune = current;
      const trial = pruneZeroCoverageRun(current, rankForCoverage(current));
      if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
    }
    if (
      thirdCompactBatch &&
      stack.length >= 200 &&
      compactMaxDropRatio <= 0 &&
      seed - compactState.lastThirdCompactBatchSeed >= 4 &&
      (compactState.lastThirdCompactBatchSeed === -Infinity || seed - compactState.lastCompactSuccessSeed >= 4)
    ) {
      compactState.lastThirdCompactBatchSeed = seed;
      const trial =
        (current.result.leakSamples === 0 ? fineThirdCompactBatch?.(current) : null) ?? thirdCompactBatch(current);
      if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
    }
    if (
      opacityPrune &&
      compactMaxDropRatio <= 0 &&
      stack.length >= 160 &&
      current.result.coveredRatio >= 0.3 &&
      current.result.leakSamples === 0 &&
      (compactState.lastCompactSuccessSeed > 0 || seed >= 32) &&
      seed - compactState.lastOpacityPruneSeed >= 4
    ) {
      compactState.lastOpacityPruneSeed = seed;
      const trial = opacityPrune(current);
      if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
    }
    if (weakWhitePrune && compactMaxDropRatio <= 0 && seed - compactState.lastCompactSuccessSeed >= 16) {
      const trial = weakWhitePrune(current);
      if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
    }
    const batched = compactor.next(current);
    if (batched) return { stack: batched, viaPropose: compactor.getStage() === 'absorb' };
    return {
      stack: propose(stack, shape, pool, null, seed, maxLayerCount, isWhite, blackThreshold, effectiveMinScale),
      viaPropose: true
    };
  }

  async function nextCoverageTrial(current: Checked, seed: number): Promise<LocalTrialResult> {
    const stack = current.stack;
    const cells = opts.getCells();
    const gaps = opts.getGaps();

    if (
      frontier &&
      maxLayerCount - stack.length >= 64 &&
      seed >= whiteState.nextWaveSeed &&
      current.result.leakRatio <= maxLeakRatio &&
      current.result.coveredRatio < 0.99 &&
      (current.result.coveredRatio >= 0.7 || (seed >= 12 && current.result.coveredRatio >= 0.5))
    ) {
      whiteState.nextWaveSeed = seed + 12;
      const trial = await growThirdWave(
        shape,
        verifier.grid,
        pool[0],
        stack,
        effectiveMinScale,
        thirdWaveLimit,
        opts.thirdCheckpoint,
        whiteState.waveRound++ * 17
      );
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    if (frontier && current.result.coveredRatio >= 0.3 && seed % 3 !== 2) {
      const trial = frontier(current, cells);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    if (
      royalReallocate &&
      stack.length === maxLayerCount &&
      current.result.coveredRatio >= 0.3 &&
      current.result.leakSamples === 0 &&
      seed % 6 === 0
    ) {
      const trial = royalReallocate(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, weakWhiteTrial: true };
    }
    if (Number.isFinite(maxLayerCount) && stack.length >= Math.max(8, maxLayerCount - 3) && seed % 8 === 0) {
      const trial = pruneForCoverage(current);
      if (trial) return { stack: trial, viaPropose: false, coveragePrune: true };
    }
    if (bandReplacement && stack.length === maxLayerCount && seed % 4 === 2) {
      const trial = bandReplacement(current, cells);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    if ((tightBlackBudget(current) && seed % 2 === 1) || (highFullBlackBudget(current) && seed % 4 === 1)) {
      blackState.budgetRefiner ??= createBudgetRefiner(
        await buildFineOptShape(request, shape, 160),
        blackThreshold,
        effectiveMinScale,
        highFullBlackBudget(current) && canReuseIndependentBudgetRefinement(current.result, maxLeakRatio),
        canUseAnchoredBudgetRefinement(request, hasResume, current.stack, current.result.coveredRatio)
      );
      const trial = blackState.budgetRefiner(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    if (
      whiteExchange &&
      seed % 8 === 6 &&
      (stack.length >= maxLayerCount - 3 || current.result.leakRatio > maxLeakRatio)
    ) {
      const trial = whiteExchange(current, cells);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }

    const needsCleanup = current.result.leakRatio > maxLeakRatio;
    if (
      fringeBatch &&
      needsCleanup &&
      current.result.leakRatio > maxLeakRatio * 1.5 &&
      stack.length >= 180 &&
      !whiteState.continueGrowth &&
      seed - whiteState.lastCoverageSeed >= 4 &&
      seed - whiteState.lastFringeBatchSeed >= 2
    ) {
      whiteState.lastFringeBatchSeed = seed;
      const trial = fringeBatch(current, cells, maxLayerCount - stack.length);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteRunTrial: true };
    }

    const severeCleanupReady =
      !royalWhite &&
      needsCleanup &&
      maxLayerCount >= 300 &&
      stack.length >= 64 &&
      current.result.leakRatio > maxLeakRatio * 1.5 &&
      (whiteState.continueGrowth || seed - whiteState.lastSevereCleanupSeed >= 2);
    if (
      !severeCleanupReady &&
      whiteRefinement &&
      seed % 4 === 2 &&
      (request.whiteCamp === 'third' || stack.length >= maxLayerCount - 3)
    ) {
      const trial = whiteRefinement(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteRunTrial: true };
    }

    const cleanupEligible =
      !royalWhite &&
      needsCleanup &&
      (severeCleanupReady ||
        whiteState.continueGrowth ||
        (current.result.leakRatio <= maxLeakRatio * 1.5 &&
          current.result.leakSamples >= (current.result.verification?.covered ?? Infinity) * 0.02 &&
          seed - whiteState.lastCoverageSeed >= 8));

    if (
      whiteBoundaryGrowth &&
      current.result.coveredRatio >= 0.7 &&
      !needsCleanup &&
      seed - whiteState.lastCoverageSeed >= 2 &&
      seed - whiteState.lastBoundaryGrowthSeed >= 3
    ) {
      whiteState.lastBoundaryGrowthSeed = seed;
      const trial = whiteBoundaryGrowth(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }

    const royalGrowthReady = !royalWhite || (stack.length >= 64 && (whiteState.continueGrowth || seed - whiteState.lastCoverageSeed >= 4));
    const tightGrowthReady =
      tightCentralGrowth && stack.length >= 320 && current.result.coveredRatio >= 0.23 && !needsCleanup && seed % 4 === 0;
    if (
      whiteGrowth &&
      royalGrowthReady &&
      (severeCleanupReady || whiteState.continueGrowth || tightGrowthReady || seed % 8 === 4) &&
      maxLayerCount - stack.length >= (royalWhite ? 32 : 16) &&
      (!needsCleanup || cleanupEligible)
    ) {
      whiteState.continueGrowth = false;
      if (severeCleanupReady) whiteState.lastSevereCleanupSeed = seed;
      const trial = needsCleanup
        ? whiteGrowth(stack, whiteState.cleanupTurn++, true, severeCleanupReady)
        : whiteGrowth(stack, whiteState.growthTurn++, false, false, canRetryWhiteGrowth(current));
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteGrowthTrial: true };
    }

    whiteState.continueGrowth = false;
    whiteState.consecutiveGrowth = 0;
    if (whitePatch) return { stack: whitePatch(current, cells, gaps, seed), viaPropose: false };

    const room = maxLayerCount - stack.length;
    if (room > 0) {
      if (seed % 32 === 12 && current.result.coveredRatio > 0.97 && (current.result.visibleColorSamples ?? 0) > 0) {
        const ids = fringeCandidates(stack, verifier.grid, cells, false, blackThreshold);
        if (ids.length) {
          const turn = blackState.fringeRound++ % (ids.length + 1);
          return { stack: reinforce(stack, turn ? [ids[turn - 1]] : ids, room), viaPropose: false };
        }
        const seamFix = opaqueSeamRepairs(
          stack,
          shape,
          pool,
          verifier.grid,
          cells,
          false,
          blackThreshold,
          room,
          blackState.opaqueRound++,
          effectiveMinScale
        );
        if (seamFix) return { stack: seamFix, viaPropose: false };
      }
      if (finishFor!.hasPending() || (current.result.coveredRatio > 0.975 && seed % 4 === 2)) {
        const rimTrial = finishFor!.next(stack, cells, maxLayerCount);
        if (rimTrial) return { stack: rimTrial, viaPropose: false };
      }
      if (current.result.coveredRatio >= 0.8 || seed % 2 === 0) {
        const bands = bandsFor!(stack, cells, seed, maxLayerCount);
        if (bands) return { stack: bands, viaPropose: false };
      }
    }
    const gap = !gaps.length ? null : gaps[seed % 2](Math.floor(seed / 2));
    return {
      stack: propose(stack, shape, pool, gap, seed, maxLayerCount, false, blackThreshold, effectiveMinScale),
      viaPropose: true
    };
  }

  async function nextTrial(current: Checked, seed: number, compact: boolean): Promise<LocalTrialResult> {
    const stack = current.stack;
    if (
      royalWhite &&
      !whiteState.polishedRoyal &&
      stats.thirdGpu !== 'accepted' &&
      stack.length >= 32 &&
      effectiveMinScale === 0.05 &&
      blackThreshold === 16
    ) {
      whiteState.polishedRoyal = true;
      const ownedGpu = opts.sharedBackend
        ? null
        : new ThirdBackend((state) => {
            stats.thirdDevice = state;
          });
      const gpu = opts.sharedBackend ?? ownedGpu!;
      try {
        const budget = compact ? stack.length - 1 : stack.length;
        const trial = await refineRoyal(
          shape,
          verifier.grid,
          pool[0],
          stack,
          budget,
          opts.thirdCheckpoint,
          royalScore(verifier.grid, pool[0], gpu),
          true
        );
        if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
      } finally {
        ownedGpu?.close();
      }
    }
    if (whiteState.growthRetry) {
      const retry = whiteState.growthRetry;
      whiteState.growthRetry = undefined;
      if (!compact && retry.current === current) {
        const trial = whiteGrowth?.retry(stack, retry.rejected);
        if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteGrowthTrial: true };
      }
    }
    return compact ? nextCompactTrial(current, seed) : nextCoverageTrial(current, seed);
  }

  return {
    hasFrontier: !!frontier,
    isTriedThirdPrune: () => compactState.triedThirdPrune,
    markThirdRebuilt: () => {
      compactState.triedThirdRebuild = true;
    },
    getLastCoverageSeed: () => whiteState.lastCoverageSeed,
    tightBlackBudget,
    highFullBlackBudget,
    onModeChanged: (seed: number) => {
      compactState.lastCompactSuccessSeed = seed;
      whiteState.consecutiveGrowth = 0;
      whiteState.continueGrowth = false;
    },
    onRejectedWhiteGrowth: (compact: boolean, best: Checked | undefined, stack: Pose[] | null) => {
      whiteState.consecutiveGrowth = 0;
      if (!compact && best && canRetryWhiteGrowth(best) && stack) {
        whiteState.growthRetry = { current: best, rejected: stack };
      }
    },
    onAccepted: (params: {
      whiteGrowthTrial: boolean;
      improvedCoverage: boolean;
      compact: boolean;
      seed: number;
    }) => {
      if (params.whiteGrowthTrial) {
        whiteState.consecutiveGrowth++;
        whiteState.continueGrowth = whiteState.consecutiveGrowth < 3;
      } else {
        whiteState.consecutiveGrowth = 0;
        whiteState.continueGrowth = false;
      }
      if (params.improvedCoverage) whiteState.lastCoverageSeed = params.seed;
      if (params.compact) compactState.lastCompactSuccessSeed = params.seed;
    },
    nextTrial
  };
}
