import { contained } from '../lib/conversion/black-fill-v2/compositor';
import { shortenThirdWave } from '../lib/conversion/black-fill-v2/thirdPrune';
import { improvesWhite } from '../lib/conversion/black-fill-v2/whitePrecision';
import { screenFan, screenSparseWhiteFan, sparseWhiteFanProfile, whiteFan, whiteFanBudget } from '../lib/conversion/black-fill-v2/whiteFan';
import { gapMap } from '../lib/conversion/black-fill-v2/adaptiveFill';
import { createCompactor } from '../lib/conversion/black-fill-v2/compaction';
import { createVerifier, preservesWhiteCells, improves, precisionGrid, shouldPreferCoarseSeed, type Checked } from '../lib/conversion/black-fill-v2/precision';
import { MAX_LEAK, noExtraArtifacts, visibleCount } from '../lib/conversion/black-fill-v2/qualityValidator';
import { resolveEffectiveMinScale } from '../lib/conversion/black-fill-v2/reachability';
import { analyzeShape } from '../lib/conversion/black-fill-v2/shapeAnalysis';
import { materials, describe as describeMaterial } from '../lib/conversion/black-fill-v2/materialGeometry';
import { restoreSeedStack } from '../lib/conversion/black-fill-v2/solver';
import { ensureBlackFillWasm } from '../lib/conversion/black-fill-v2/wasmKernel';
import { resolveMaxOutsideCyan, shouldUseTightThirdSeed, isNearCentralWhitePocket, isTightAngularThirdPocket } from '../lib/conversion/black-fill-v2/whiteFillGeometry';
import { PrecisionControlState } from '../lib/conversion/black-fill-v2/precisionControl';
import { createBlackCompactRebuildState, runBlackCompactRebuildStep, stripBlackFreeRiders } from '../lib/conversion/black-fill-v2/blackPrecisionLoop';
import { WhitePrecisionGpuController } from '../lib/conversion/black-fill-v2/whitePrecisionLoop';
import { createLocalTrialScheduler } from '../lib/conversion/black-fill-v2/precisionTrialScheduler';
import type { DecorationLayer } from '../types/role';
import type { FillRequest, Material, Pose, PrecisionStats } from '../lib/conversion/black-fill-v2/types';
import {
  PRECISION_WORKER_CONFIG,
  type PrecisionControlMode,
  type PrecisionInput,
  type PrecisionOutput
} from './precisionWorkerProtocol';

export type { PrecisionControlMode, PrecisionInput, PrecisionOutput };

const scope = globalThis as unknown as {
  postMessage: (output: PrecisionOutput, transfer?: Transferable[]) => void;
  onmessage: (e: MessageEvent<PrecisionInput>) => void;
};

const control = new PrecisionControlState((output, transfer) => scope.postMessage(output, transfer));

scope.onmessage = ({ data }) => {
  if ('request' in data) {
    control.reset(data.initialMode);
    void run(data.request, data.resumeDecorations).catch((e) => control.reportError(e));
  } else {
    control.handleControlMessage(data);
  }
};

async function run(request: FillRequest, resumeDecorations?: readonly DecorationLayer[]) {
  const analyzedShape = analyzeShape(request.draft, request.options.positionRange);
  if (!analyzedShape) throw Error('Invalid fill outline');
  const shape = analyzedShape;
  const {
    targetCoverage,
    blackThreshold,
    maxLayerCount = Infinity,
    maxLeakRatio = MAX_LEAK,
    stallCompactSeconds = 300,
    minLayerGainCells = 0
  } = request.options;
  const isWhite = !!request.whiteCamp;
  const royalWhite = request.whiteCamp === 'royal';
  const materialCode = royalWhite
    ? PRECISION_WORKER_CONFIG.royalMaterialCode
    : PRECISION_WORKER_CONFIG.thirdMaterialCode;
  const tightThirdSeed =
    request.whiteCamp === 'third' &&
    maxLayerCount >= 160 &&
    shouldUseTightThirdSeed(shape, blackThreshold, request.options.concentrateCyan !== false);
  const tightCentralGrowth = tightThirdSeed && maxLayerCount >= 320 && isNearCentralWhitePocket(shape);
  const angularHighGrowth = request.whiteCamp === 'third' && maxLayerCount >= 900 &&
    isTightAngularThirdPocket(shape, blackThreshold, request.options.concentrateCyan !== false);
  const thirdWaveLimit = angularHighGrowth
    ? Math.min(maxLayerCount, PRECISION_WORKER_CONFIG.thirdWaveCap)
    : maxLayerCount;

  await ensureBlackFillWasm(angularHighGrowth);
  const effectiveMinScale = resolveEffectiveMinScale(request.options.minDecoScale, shape.extent);
  const pool: Material[] = [];
  if (request.whiteCamp) {
    const part = request.parts.find((p) => p.code === materialCode);
    const m = part && describeMaterial(part, request, 0);
    if (m) pool.push(m);
    if (!m) throw Error('Missing white fill material: ' + request.whiteCamp);
  } else {
    pool.push(...(await materials(request, () => undefined)));
  }

  let last = 0;
  let lastYield = performance.now();
  let lastTickAt = performance.now();
  const stats: PrecisionStats = {
    seed: 0,
    branch: 'verify',
    attempts: 0,
    outside: 0,
    color: 0,
    noGain: 0,
    limit: 0,
    empty: 0,
    mode: control.userMode,
    paused: false,
    autoCompacted: false
  };
  const onResumed = (now: number) => {
    lastTickAt = now;
    lastYield = now;
  };
  const yieldAndCheckPause = () => control.yieldAndCheckPause(stats, onResumed);

  const verifier = createVerifier(request, shape, 128, pool, yieldAndCheckPause);
  const { width, height } = verifier.grid;
  if (!isWhite && width * height >= PRECISION_WORKER_CONFIG.largeBlackRasterCells) {
    control.enableMessageChannelYield();
  }
  const cyanLimit = resolveMaxOutsideCyan(
    blackThreshold,
    request.whiteCamp === 'third' && request.options.concentrateCyan !== false
  );
  const fanCyanLimit = cyanLimit ? Math.max(9, Math.min(cyanLimit, Math.round(cyanLimit * 0.55))) : 24;

  let cells: Uint8Array = new Uint8Array(0);
  let best: Checked | undefined;
  let compactMaxDropRatio = Math.max(0, request.options.compactMaxDropRatio ?? 0);
  let compactPeakCovered = 0;
  const getCompactFloor = () => {
    if (compactPeakCovered <= 0) return { cells: undefined, ratio: undefined };
    if (compactMaxDropRatio <= 0) {
      return { cells: compactPeakCovered, ratio: compactPeakCovered / verifier.grid.total };
    }
    const floorCells = Math.max(1, Math.ceil(compactPeakCovered - verifier.grid.total * compactMaxDropRatio));
    return { cells: floorCells, ratio: floorCells / verifier.grid.total };
  };

  let rankedCoverage: Checked | undefined;
  let coverageReport: ReturnType<typeof verifier.rankRedundancy>;
  const rankForCoverage = (checked: Checked) => {
    if (rankedCoverage !== checked) {
      coverageReport = verifier.rankRedundancy(checked);
      rankedCoverage = checked;
    }
    return coverageReport;
  };

  const compactor = createCompactor(
    shape,
    effectiveMinScale,
    (checked) => (isWhite ? rankForCoverage(checked) : verifier.rankRedundancy(checked)),
    { pool, white: isWhite, threshold: blackThreshold },
    () => {
      const floor = getCompactFloor();
      if (floor.cells === undefined || !best?.result.verification) {
        return { allowDrop: false, remainingCells4x: 0 };
      }
      const rem8 = Math.max(0, best.result.verification.covered - floor.cells);
      const maxSingleLayerDrop2x = Math.max(12, Math.floor((verifier.grid.total * 0.00015) / 16));
      return { allowDrop: compactMaxDropRatio > 0, remainingCells4x: Math.floor(rem8 / 16), maxSingleLayerDrop2x };
    }
  );

  let gaps: ReturnType<typeof gapMap>[] = [];
  const gapLookups = (snapshot: Uint8Array) =>
    ([4, 2] as const).map((stride) => {
      let lookup: ReturnType<typeof gapMap> | undefined;
      return (seed: number) => {
        lookup ??= gapMap(verifier.grid, snapshot, stride);
        return lookup(seed);
      };
    });

  function commitBest(checked: Checked, source: 'growth' | 'resume' | 'compact') {
    best = checked;
    cells = verifier.mask(checked);
    const covered = checked.result.verification?.covered ?? 0;
    // A compact rebuild must not lower the peak used to limit accumulated loss.
    if (source === 'growth') compactPeakCovered = covered;
    if (source === 'resume') compactPeakCovered = Math.max(compactPeakCovered, covered);
    compactor.reset();
    gaps = control.userMode === 'compact' ? [] : gapLookups(cells);
    control.report({ best: checked.result, stats: { ...stats }, diagnostic: { width, height, cells } });
    last = performance.now();
  }

  const hasResume = !!resumeDecorations?.length;
  const thirdCheckpoint = async () => {
    await yieldAndCheckPause();
    if (performance.now() - last > PRECISION_WORKER_CONFIG.progressHeartbeatMs) {
      control.report({ stats: { ...stats } });
      last = performance.now();
    }
    return !control.modeChanged;
  };

  const blackRebuild = createBlackCompactRebuildState(request, shape);
  let scheduler!: ReturnType<typeof createLocalTrialScheduler>;
  const whiteGpu = new WhitePrecisionGpuController({
    request,
    shape,
    pool,
    verifier,
    control,
    stats,
    materialCode,
    royalWhite,
    effectiveMinScale,
    maxLayerCount,
    maxLeakRatio,
    cyanLimit,
    hasFrontier: request.whiteCamp === 'third',
    hasResume,
    getBest: () => best,
    getCells: () => cells,
    onAcceptBest: (checked, accepted99) => {
      stats.thirdGpu = accepted99 ? 'accepted' : 'running';
      commitBest(checked, 'growth');
    },
    onMarkThirdRebuilt: () => scheduler.markThirdRebuilt(),
    thirdCheckpoint,
    yieldAndCheckPause
  });

  try {
    await runLoop();
  } finally {
    whiteGpu.backend?.close();
  }

  async function runLoop() {
    scheduler = createLocalTrialScheduler({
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
      rankForCoverage,
      getCompactMaxDropRatio: () => compactMaxDropRatio,
      getCells: () => cells,
      getGaps: () => gaps,
      isModeChanged: () => control.modeChanged,
      thirdCheckpoint,
      sharedBackend: whiteGpu.backend
    });

    await whiteGpu.prepareInitialSeed();

    async function restoreResumeSeed(): Promise<Pose[] | undefined> {
      if (!resumeDecorations?.length) return undefined;
      if (isWhite && resumeDecorations.some((d) => d.code !== materialCode)) {
        throw Error('Expected ' + materialCode);
      }
      const restored = restoreSeedStack(resumeDecorations, pool, request);
      if (isWhite && restored.length > maxLayerCount) {
        control.userMode = 'coverage';
        stats.mode = control.userMode;
        if (restored.every((p) => p.sx >= effectiveMinScale && p.sy >= effectiveMinScale && contained(p, shape))) {
          const capped = restored.slice(-PRECISION_WORKER_CONFIG.shaderPoseCapacity);
          if (whiteGpu.search) await whiteGpu.publishWhite(capped.slice(-maxLayerCount));
          return capped;
        }
        return undefined;
      }
      if (restored.length) {
        const checked = await verifier.checkSeed(restored);
        if (typeof checked !== 'string' && (!isWhite || checked.result.leakRatio <= maxLeakRatio)) {
          if (!isWhite && checked.result.coveredRatio >= targetCoverage) control.userMode = 'compact';
          stats.mode = control.userMode;
          stats.branch = control.userMode === 'compact' ? 'compact' : 'patch';
          commitBest(checked, 'resume');
        }
      }
      return undefined;
    }

    function syncControlAndStall(dt: number): { reachedTarget: boolean; compact: boolean } {
      if (control.compactBudgetChanged) {
        control.compactBudgetChanged = false;
        if (control.liveCompactDropRatio !== null) compactMaxDropRatio = control.liveCompactDropRatio;
        if (best) compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
        compactor.reset();
        blackRebuild.lnsConsecutiveFails = 0;
        control.report({ stats: { ...stats } });
      }

      if (control.modeChanged) {
        control.modeChanged = false;
        scheduler.onModeChanged(stats.seed);
        previousIncomingImproved = false;
        control.appliedModeRevision = control.requestedModeRevision;
        stats.mode = control.userMode;
        stats.autoCompacted = control.autoCompacted;
        if (control.userMode === 'compact') {
          control.pending = undefined;
          if (best) compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
          compactor.reset();
          blackRebuild.lnsConsecutiveFails = 0;
          gaps = [];
        } else if (best) {
          activeCoverageMs = 0;
          gaps = gapLookups(cells);
        }
        control.report({ stats: { ...stats } });
      }

      const reachedTarget = !isWhite && !!(best && best.result.coveredRatio >= targetCoverage);
      if (!isWhite && !reachedTarget && best && control.userMode === 'coverage' && stallCompactSeconds > 0) {
        activeCoverageMs += dt;
        if (activeCoverageMs >= stallCompactSeconds * 1000) {
          control.userMode = 'compact';
          control.autoCompacted = true;
          stats.mode = 'compact';
          stats.autoCompacted = true;
          control.pending = undefined;
          compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
          compactor.reset();
          gaps = [];
          control.report({ stats: { ...stats } });
        }
      }

      return {
        reachedTarget,
        compact: !!(best && (reachedTarget || control.userMode === 'compact'))
      };
    }

    async function verifyAndFilterCandidate(params: {
      stack: Pose[] | null;
      incoming: boolean;
      compact: boolean;
      trimThird: boolean;
      coveragePrune: boolean;
      strictCoverageTrial: boolean;
      whiteRunTrial: boolean;
      whiteGrowthTrial: boolean;
      weakWhiteTrial: boolean;
      compactFloor: { cells: number | undefined; ratio: number | undefined };
    }): Promise<{ checked: Checked | 'limit' | 'outside' | 'color' | 'noGain' | 'empty'; budgetTrim: boolean }> {
      const {
        stack,
        incoming,
        compact,
        trimThird,
        coveragePrune,
        strictCoverageTrial,
        whiteRunTrial,
        whiteGrowthTrial,
        weakWhiteTrial,
        compactFloor
      } = params;
      const protectTightWhite =
        !compact && tightCentralGrowth && best && best.result.coveredRatio >= 0.23 && best.result.leakRatio <= maxLeakRatio;
      const strictWhiteArtifacts = maxLayerCount >= 900 && !!protectTightWhite;
      const budgetTrim = !!(
        trimThird &&
        angularHighGrowth &&
        best?.result.verification &&
        stack &&
        best.stack.length > thirdWaveLimit &&
        stack.length <= thirdWaveLimit
      );

      let checked: Checked | 'limit' | 'outside' | 'color' | 'noGain' | 'empty';
      if (!stack?.length) {
        checked = 'empty';
      } else if (incoming) {
        checked = await verifier.checkSeed(stack, best, compact, strictWhiteArtifacts);
      } else if (budgetTrim && best && best.result.verification) {
        const { total } = best.result.verification;
        checked = await verifier.check(stack, best, true, Math.ceil(total * 0.99));
        if (
          typeof checked !== 'string' &&
          (checked.result.verification?.total !== total ||
            checked.result.coveredRatio < 0.99 ||
            checked.result.spillSamples ||
            checked.result.leakSamples > best.result.leakSamples ||
            checked.result.largestLeakArea > best.result.largestLeakArea ||
            checked.result.backgroundLoss > best.result.backgroundLoss ||
            visibleCount(checked.result) > visibleCount(best.result))
        ) {
          checked = 'noGain';
        }
      } else if (coveragePrune && best) {
        checked = await verifier.check(stack, best, true, best.result.verification?.covered);
      } else if (compact && best) {
        const pass4x = await verifier.prescreenCompact(stack, best, compactMaxDropRatio, compactFloor.ratio);
        checked = pass4x ? await verifier.check(stack, best, true, compactFloor.cells) : 'noGain';
      } else {
        checked = await verifier.check(stack, best, compact, undefined, strictWhiteArtifacts);
      }

      if (
        !budgetTrim &&
        (coveragePrune ||
          strictCoverageTrial ||
          protectTightWhite ||
          (!compact && best && scheduler.highFullBlackBudget(best))) &&
        best &&
        typeof checked !== 'string' &&
        (!noExtraArtifacts(best.result, checked.result) ||
          visibleCount(checked.result) > visibleCount(best.result) ||
          (whiteRunTrial && best.result.leakSamples > 0 && checked.result.leakSamples >= best.result.leakSamples) ||
          (whiteGrowthTrial &&
            best.result.leakRatio > maxLeakRatio &&
            checked.result.leakRatio > maxLeakRatio &&
            (royalWhite || checked.result.leakSamples >= best.result.leakSamples)))
      ) {
        checked = 'noGain';
      }
      if (weakWhiteTrial && best && typeof checked !== 'string' && !preservesWhiteCells(best, checked)) {
        checked = 'noGain';
      }
      if (isWhite && typeof checked !== 'string' && checked.result.leakRatio > maxLeakRatio) {
        checked = 'color';
      }
      return { checked, budgetTrim };
    }

    const oversized = await restoreResumeSeed();

    if (whiteGpu.search && !best) whiteGpu.phase('preparing');

    const allowFan = request.whiteCamp === 'third' && !!pool.length;
    const fanGrid =
      allowFan && width * height > PRECISION_WORKER_CONFIG.largeFanGridCells ? precisionGrid(shape, 4) : verifier.grid;
    let previousIncomingImproved = false;
    let activeCoverageMs = 0;
    let fanRound = 0;
    let sparseFanRound = 0;
    let lastSparseFanSeed = 0;
    let triedThirdTail = false;

    for (;;) {
      if (control.paused) await control.pauseAtCheckpoint(stats, onResumed);

      const now = performance.now();
      const dt = Math.max(0, now - lastTickAt);
      lastTickAt = now;

      const { compact } = syncControlAndStall(dt);
      if (!compact && (await whiteGpu.runExchangeStep())) continue;
      if (!compact && (await whiteGpu.runRebuildStep(oversized))) continue;

      const trimThird = !compact && scheduler.hasFrontier && !!best && best.result.coveredRatio >= 0.99;
      if (trimThird && best && scheduler.isTriedThirdPrune() && !triedThirdTail) {
        triedThirdTail = true;
        const shorter = await shortenThirdWave(best, verifier, thirdCheckpoint);
        if (!control.modeChanged && shorter !== best) {
          commitBest(shorter, 'growth');
        }
        continue;
      }

      if (compact) control.userMode = 'compact';
      stats.mode = compact ? 'compact' : 'coverage';

      const preferIncoming = shouldPreferCoarseSeed(
        isWhite,
        previousIncomingImproved,
        best?.result.coveredRatio,
        control.pending?.coveredRatio
      );
      const rawIncoming =
        compact || trimThird || (best && stats.branch === 'verify' && !preferIncoming) ? undefined : control.pending;
      previousIncomingImproved = false;
      if (rawIncoming || compact) control.pending = undefined;
      const incoming =
        !isWhite && best && rawIncoming && rawIncoming.coveredRatio <= best.result.coveredRatio
          ? undefined
          : rawIncoming;
      const sparseProfile =
        allowFan && !incoming && !compact && stats.attempts > 0
          ? sparseWhiteFanProfile(maxLayerCount, sparseFanRound)
          : undefined;
      const useSparseFan =
        !!sparseProfile &&
        (sparseFanRound === 0 || stats.seed - Math.max(scheduler.getLastCoverageSeed(), lastSparseFanSeed) >= 12);
      const useFan =
        allowFan &&
        !incoming &&
        !compact &&
        !trimThird &&
        stats.attempts > 0 &&
        (useSparseFan || fanRound === 0 || (best && stats.seed % 384 === 383));

      if (!best && !incoming && !useFan) {
        await new Promise((resolve) => setTimeout(resolve, PRECISION_WORKER_CONFIG.idleWaitMs));
        lastYield = performance.now();
        lastTickAt = lastYield;
        continue;
      }
      if (performance.now() - lastYield >= PRECISION_WORKER_CONFIG.yieldIntervalMs) {
        await yieldAndCheckPause();
        lastYield = performance.now();
      }

      if (compact && !isWhite && best && best.stack.length > 8 && compactor.isIdle()) {
        stats.branch = 'compact';
        stats.attempts++;
        const improved = await runBlackCompactRebuildStep({
          state: blackRebuild,
          best,
          shape,
          pool,
          verifier,
          threshold: blackThreshold,
          minScale: effectiveMinScale,
          maxLeakRatio,
          compactMaxDropRatio,
          compactFloor: getCompactFloor(),
          shouldAbort: () => control.paused || control.modeChanged || control.compactBudgetChanged
        });
        if (improved) {
          commitBest(improved, 'compact');
        } else {
          stats.noGain++;
          if (performance.now() - last > PRECISION_WORKER_CONFIG.progressHeartbeatMs) {
            control.report({ stats: { ...stats } });
            last = performance.now();
          }
        }
        continue;
      }

      stats.branch = incoming ? 'verify' : compact ? 'compact' : 'patch';
      let stack: Pose[] | null;
      let viaPropose = false;
      let coveragePrune = false;
      let strictCoverageTrial = false;
      let whiteRunTrial = false;
      let whiteGrowthTrial = false;
      let weakWhiteTrial = false;

      if (incoming) {
        stack =
          isWhite && incoming.decorations.some((d) => d.code !== materialCode)
            ? []
            : restoreSeedStack(incoming.decorations, pool, request);
        if (angularHighGrowth && best && best.stack.length >= 550) {
          for (let i = stack.length - 1, j = best.stack.length - 1; i >= 0 && j >= 0; i--, j--) {
            const p = stack[i];
            const q = best.stack[j];
            if (
              p.m !== q.m ||
              p.x !== q.x ||
              p.y !== q.y ||
              p.sx !== q.sx ||
              p.sy !== q.sy ||
              p.deg !== q.deg ||
              p.cos !== q.cos ||
              p.sin !== q.sin
            ) {
              break;
            }
            stack[i] = q;
          }
        }
      } else if (useFan) {
        if (useSparseFan && sparseProfile) {
          sparseFanRound++;
          lastSparseFanSeed = stats.seed++;
          const draftBudget = Math.min(maxLayerCount, sparseProfile.budget);
          stack = screenSparseWhiteFan(
            shape,
            pool[0],
            draftBudget,
            effectiveMinScale,
            sparseProfile,
            fanGrid,
            blackThreshold,
            cyanLimit,
            fanCyanLimit,
            sparseFanRound === 1
          );
        } else {
          const draftBudget = whiteFanBudget(maxLayerCount, best?.stack.length ?? 0, fanRound);
          const turn = 16 + 12 * fanRound++;
          stats.seed++;
          stack = screenFan(whiteFan(shape, pool[0], draftBudget, turn, effectiveMinScale), fanGrid, fanCyanLimit);
        }
      } else if (best) {
        const trial = await scheduler.nextTrial(best, stats.seed++, compact || trimThird);
        stack = trial.stack;
        viaPropose = trial.viaPropose;
        coveragePrune = trimThird || trial.coveragePrune === true;
        strictCoverageTrial = trial.strictCoverageTrial === true || (!compact && scheduler.tightBlackBudget(best));
        whiteRunTrial = trial.whiteRunTrial === true;
        whiteGrowthTrial = trial.whiteGrowthTrial === true;
        weakWhiteTrial = trial.weakWhiteTrial === true;
      } else {
        continue;
      }

      stats.attempts++;
      const compactFloor = compact ? getCompactFloor() : { cells: undefined, ratio: undefined };
      const { checked, budgetTrim } = await verifyAndFilterCandidate({
        stack,
        incoming: !!incoming,
        compact,
        trimThird,
        coveragePrune,
        strictCoverageTrial,
        whiteRunTrial,
        whiteGrowthTrial,
        weakWhiteTrial,
        compactFloor
      });

      if (typeof checked === 'string') {
        if (whiteGrowthTrial) scheduler.onRejectedWhiteGrowth(compact, best, stack);
        stats[checked]++;
      } else if (
        budgetTrim ||
        (isWhite && !compact
          ? improvesWhite(checked.result, best?.result, maxLeakRatio)
          : improves(
              checked.result,
              best?.result,
              targetCoverage,
              compact,
              maxLeakRatio,
              minLayerGainCells,
              compactFloor.ratio
            ))
      ) {
        let accepted = checked;
        if (!compact && !isWhite && best) {
          accepted = await stripBlackFreeRiders(
            accepted,
            best,
            verifier,
            targetCoverage,
            maxLeakRatio,
            minLayerGainCells
          );
        }
        const prevRatio = best?.result.coveredRatio ?? -1;
        if (compact && best) accepted.result.originalLayerCount = best.result.originalLayerCount;
        best = accepted;
        scheduler.onAccepted({
          whiteGrowthTrial,
          improvedCoverage: best.result.coveredRatio > prevRatio,
          compact,
          seed: stats.seed
        });
        previousIncomingImproved = !!incoming;
        if (trimThird) compactor.onAccepted(best, viaPropose);
        if (!compact || compactPeakCovered <= 0) {
          compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
        }
        if (best.result.coveredRatio > prevRatio) activeCoverageMs = 0;
        if (compact) {
          if (weakWhiteTrial) compactor.reset();
          else compactor.onAccepted(best, viaPropose);
        }
        cells = verifier.mask(best);
        if (!isWhite && best.result.coveredRatio >= targetCoverage) {
          control.userMode = 'compact';
          stats.mode = 'compact';
        }
        control.report({ best: best.result, stats: { ...stats }, diagnostic: { width, height, cells } });
        gaps = compact || (!isWhite && best.result.coveredRatio >= targetCoverage) ? [] : gapLookups(cells);
        last = performance.now();
      } else {
        stats.noGain++;
      }

      if (performance.now() - last > PRECISION_WORKER_CONFIG.progressHeartbeatMs) {
        control.report({ stats: { ...stats } });
        last = performance.now();
      }
    }
  }
}
