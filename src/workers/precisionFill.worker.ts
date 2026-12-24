import { improvesWhite, whitePatchSearch } from '../lib/conversion/black-fill-v2/whitePrecision';
import { screenFan, whiteFan } from '../lib/conversion/black-fill-v2/whiteFan';
import { fringeCandidates, opaqueSeamRepairs, reinforce } from '../lib/conversion/black-fill-v2/fringeRepair';
import { bandSearch, rimFinisher } from '../lib/conversion/black-fill-v2/edgeBands';
import { gapMap, propose } from '../lib/conversion/black-fill-v2/adaptiveFill';
import { buildFineOptShape, runCleanResynthesis, runShrinkOptimizeHeal } from '../lib/conversion/black-fill-v2/cleanRebuild';
import { createCompactor } from '../lib/conversion/black-fill-v2/compaction';
import { createVerifier, improves, precisionGrid, shouldPreferCoarseSeed, type Checked } from '../lib/conversion/black-fill-v2/precision';
import { MAX_LEAK } from '../lib/conversion/black-fill-v2/qualityValidator';
import { resolveEffectiveMinScale } from '../lib/conversion/black-fill-v2/reachability';
import { analyzeShape } from '../lib/conversion/black-fill-v2/shapeAnalysis';
import { materials, describe as describeMaterial } from '../lib/conversion/black-fill-v2/materialGeometry';
import { restoreSeedStack } from '../lib/conversion/black-fill-v2/solver';
import { ensureBlackFillWasm } from '../lib/conversion/black-fill-v2/wasmKernel';
import { resolveMaxOutsideCyan } from '../lib/conversion/black-fill-v2/whiteFillGeometry';
import type { DecorationLayer } from '../types/role';
import type { BlackFillV2Result, FillRequest, Material, Pose, PrecisionStats } from '../lib/conversion/black-fill-v2/types';

export type PrecisionControlMode = 'coverage' | 'compact';
export type PrecisionInput =
  | { request: FillRequest; initialMode?: PrecisionControlMode; resumeDecorations?: readonly DecorationLayer[] }
  | { candidate: BlackFillV2Result }
  | { control: 'setMode'; mode: PrecisionControlMode; revision: number }
  | { control: 'setCompactDropBudget'; maxDropRatio: number }
  | { control: 'pause' }
  | { control: 'resume' };
type PrecisionProgress = {
  stats: PrecisionStats;
  best?: BlackFillV2Result;
  diagnostic?: { width: number; height: number; cells: Uint8Array };
};

export type PrecisionOutput =
  | { error: string }
  | (PrecisionProgress & { revision: number });

const scope = globalThis as unknown as {
  postMessage: (output: PrecisionOutput, transfer?: Transferable[]) => void;
  onmessage: (e: MessageEvent<PrecisionInput>) => void;
};

let pending: BlackFillV2Result | undefined;
let userMode: PrecisionControlMode = 'coverage';
let modeChanged = false;
let requestedModeRevision = 0;
let appliedModeRevision = 0;
let paused = false;
let pauseWake: (() => void) | null = null;
let autoCompacted = false;
let liveCompactDropRatio: number | null = null;
let compactBudgetChanged = false;

function report(progress: PrecisionProgress) {
  scope.postMessage({ ...progress, revision: appliedModeRevision });
}

scope.onmessage = ({ data }) => {
  if ('request' in data) {
    pending = undefined;
    userMode = data.initialMode ?? 'coverage';
    modeChanged = false;
    requestedModeRevision = appliedModeRevision = 0;
    paused = false;
    pauseWake = null;
    autoCompacted = false;
    liveCompactDropRatio = null;
    compactBudgetChanged = false;
    void run(data.request, data.resumeDecorations).catch(e => scope.postMessage({ error: String(e) }));
  } else if ('candidate' in data) {
    pending = data.candidate;
  } else if (data.control === 'setMode') {
    userMode = data.mode;
    requestedModeRevision = data.revision;
    modeChanged = true;
    if (data.mode === 'coverage') {
      autoCompacted = false;
    }
  } else if (data.control === 'setCompactDropBudget') {
    liveCompactDropRatio = Math.max(0, data.maxDropRatio);
    compactBudgetChanged = true;
  } else if (data.control === 'pause') {
    paused = true;
  } else if (data.control === 'resume') {
    if (paused) {
      paused = false;
      const wake = pauseWake;
      pauseWake = null;
      wake?.();
    }
  }
};

async function run(request: FillRequest, resumeDecorations?: readonly DecorationLayer[]) {
  const shape = analyzeShape(request.draft, request.options.positionRange);
  if (!shape) throw Error('Invalid fill outline');
  await ensureBlackFillWasm();
  const {
    targetCoverage,
    blackThreshold,
    maxLayerCount = Infinity,
    maxLeakRatio = MAX_LEAK,
    stallCompactSeconds = 300,
    minLayerGainCells = 0
  } = request.options;
  const isWhite = !!request.whiteCamp;
  const effectiveMinScale = resolveEffectiveMinScale(request.options.minDecoScale, shape.extent);
  const pool: Material[] = [];
  if (request.whiteCamp) {
    const part = request.parts.find(p => p.code === (request.whiteCamp === 'third' ? 'third_deco_45' : 'royal_deco_47'));
    const m = part && describeMaterial(part, request, 0);
    if (m) pool.push(m);
  } else pool.push(...await materials(request, () => undefined));
  const verifier = createVerifier(request, shape, 128, pool, yieldAndCheckPause);
  const { width, height } = verifier.grid;
  const cyanLimit = resolveMaxOutsideCyan(blackThreshold, request.whiteCamp === 'third' && request.options.concentrateCyan !== false);
  const fanCyanLimit = cyanLimit ? Math.max(9, Math.min(cyanLimit, Math.round(cyanLimit * 0.55))) : 24;
  const stats: PrecisionStats = {
    seed: 0,
    branch: 'verify',
    attempts: 0,
    outside: 0,
    color: 0,
    noGain: 0,
    limit: 0,
    empty: 0,
    mode: userMode,
    paused: false,
    autoCompacted: false
  };
  const whitePatch = isWhite ? whitePatchSearch(shape, pool, verifier.grid, blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount) : null;
  const bandsFor = isWhite ? null : bandSearch(shape, pool, verifier.grid, false, blackThreshold, effectiveMinScale, minLayerGainCells);
  const finishFor = isWhite ? null : rimFinisher(shape, pool, verifier.grid, false, blackThreshold, cyanLimit, effectiveMinScale, minLayerGainCells);
  let cells = new Uint8Array(0) as Uint8Array;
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
  const compactor = createCompactor(
    shape,
    effectiveMinScale,
    verifier.rankRedundancy,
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
  // The mask snapshot is immutable. Only build the stride actually queried
  // by a fallback proposal; a stronger incoming seed may supersede it first.
  const gapLookups = (snapshot: Uint8Array) => ([4, 2] as const).map(stride => {
    let lookup: ReturnType<typeof gapMap> | undefined;
    return (seed: number) => {
      lookup ??= gapMap(verifier.grid, snapshot, stride);
      return lookup(seed);
    };
  });
  let previousIncomingImproved = false;
  let last = 0;
  let lastYield = performance.now();
  let lastTickAt = performance.now();
  let activeCoverageMs = 0;
  let fringeRound = 0;
  let opaqueRound = 0;
  let fanRound = 0;
  let fineShapePromise: Promise<typeof shape> | null = null;
  let lnsRound = 0;
  let lnsConsecutiveFails = 0;
  let cleanRebuildRound = 0;
  const getFineShape = () => {
    if (!fineShapePromise) fineShapePromise = buildFineOptShape(request, shape, 128);
    return fineShapePromise;
  };

  if (resumeDecorations?.length) {
    const restored = restoreSeedStack(resumeDecorations, pool, request);
    if (restored.length) {
      const checked = await verifier.checkSeed(restored);
      if (typeof checked !== 'string') {
        best = checked;
        compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
        cells = verifier.mask(best);
        if (best.result.coveredRatio >= targetCoverage) userMode = 'compact';
        stats.mode = userMode;
        stats.branch = userMode === 'compact' ? 'compact' : 'patch';
        gaps = userMode === 'compact' ? [] : gapLookups(cells);
        report({ best: best.result, stats: { ...stats }, diagnostic: { width, height, cells } });
        last = performance.now();
      }
    }
  }

  // The fan is specific to the slanted white lip of the third-camp material.
  // Larger grids use a smaller screening buffer, never a smaller acceptance grid.
  const allowFan = request.whiteCamp === 'third' && !!pool.length;
  const fanGrid = allowFan && width * height > 4_000_000 ? precisionGrid(shape, 4) : verifier.grid;
  const localTrial = (current: Checked, seed: number, compact: boolean) => {
    const stack = current.stack;
    if (compact) {
      const batched = compactor.next(current);
      if (batched) return { stack: batched, viaPropose: compactor.getStage() === 'absorb' };
      return { stack: propose(stack, shape, pool, null, seed, maxLayerCount, isWhite, blackThreshold, effectiveMinScale), viaPropose: true };
    }
    if (whitePatch) return { stack: whitePatch(current, cells, gaps, seed), viaPropose: false };
    const room = maxLayerCount - stack.length;
    if (room > 0) {
      if (seed % 32 === 12 && current.result.coveredRatio > 0.97 && (current.result.visibleColorSamples ?? 0) > 0) {
        const ids = fringeCandidates(stack, verifier.grid, cells, false, blackThreshold);
        if (ids.length) {
          const turn = fringeRound++ % (ids.length + 1);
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
          opaqueRound++,
          effectiveMinScale
        );
        if (seamFix) return { stack: seamFix, viaPropose: false };
      }
      if (finishFor!.hasPending() || (current.result.coveredRatio > 0.975 && seed % 4 === 2)) {
        const rimTrial = finishFor!.next(stack, cells, maxLayerCount);
        if (rimTrial) return { stack: rimTrial, viaPropose: false };
      }
      if (current.result.coveredRatio >= 0.80 || seed % 2 === 0) {
        const bands = bandsFor!(stack, cells, seed, maxLayerCount);
        if (bands) return { stack: bands, viaPropose: false };
      }
    }
    const gap = !gaps.length ? null : gaps[seed % 2](Math.floor(seed / 2));
    return { stack: propose(stack, shape, pool, gap, seed, maxLayerCount, false, blackThreshold, effectiveMinScale), viaPropose: true };
  };

  async function pauseAtCheckpoint() {
    if (!paused) return;
    stats.paused = true;
    report({ stats: { ...stats } });
    while (paused) {
      await new Promise<void>(resolve => { pauseWake = resolve; });
    }
    stats.paused = false;
    lastTickAt = performance.now();
    lastYield = lastTickAt;
    report({ stats: { ...stats } });
  }

  async function yieldAndCheckPause() {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    if (paused) await pauseAtCheckpoint();
  }

  for (;;) {
    if (paused) await pauseAtCheckpoint();

    const now = performance.now();
    const dt = Math.max(0, now - lastTickAt);
    lastTickAt = now;

    if (compactBudgetChanged) {
      compactBudgetChanged = false;
      if (liveCompactDropRatio !== null) compactMaxDropRatio = liveCompactDropRatio;
      if (best) compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
      compactor.reset();
      lnsConsecutiveFails = 0;
      report({ stats: { ...stats } });
    }

    if (modeChanged) {
      modeChanged = false;
      previousIncomingImproved = false;
      appliedModeRevision = requestedModeRevision;
      stats.mode = userMode;
      stats.autoCompacted = autoCompacted;
      if (userMode === 'compact') {
        pending = undefined;
        if (best) compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
        compactor.reset();
        lnsConsecutiveFails = 0;
        gaps = [];
      } else if (best) {
        activeCoverageMs = 0;
        gaps = gapLookups(cells);
      }
      report({ stats: { ...stats } });
    }

    const reachedTarget = !!(best && best.result.coveredRatio >= targetCoverage);
    if (!reachedTarget && best && userMode === 'coverage' && stallCompactSeconds > 0) {
      activeCoverageMs += dt;
      if (activeCoverageMs >= stallCompactSeconds * 1000) {
        userMode = 'compact';
        autoCompacted = true;
        stats.mode = 'compact';
        stats.autoCompacted = true;
        pending = undefined;
        compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
        compactor.reset();
        gaps = [];
        report({ stats: { ...stats } });
      }
    }

    const compact = !!(best && (reachedTarget || userMode === 'compact'));
    if (compact) userMode = 'compact';
    stats.mode = compact ? 'compact' : 'coverage';
    // After an accepted black seed, don't spend an expensive local raster
    // trial on a still-partial preview if a materially stronger coarse seed
    // already arrived. Once it fails or the gap is small, alternate as before.
    const preferIncoming = shouldPreferCoarseSeed(isWhite, previousIncomingImproved, best?.result.coveredRatio, pending?.coveredRatio);
    const rawIncoming = compact || (best && stats.branch === 'verify' && !preferIncoming) ? undefined : pending;
    previousIncomingImproved = false;
    if (rawIncoming || compact) pending = undefined;
    const incoming = (!isWhite && best && rawIncoming && rawIncoming.coveredRatio <= best.result.coveredRatio)
      ? undefined
      : rawIncoming;
    const useFan = allowFan && !incoming && !compact && stats.attempts > 0 &&
      (fanRound === 0 || (best && stats.seed % 384 === 383));
    if (!best && !incoming && !useFan) {
      await new Promise(resolve => setTimeout(resolve, 25));
      lastYield = performance.now();
      lastTickAt = lastYield;
      continue;
    }
    if (performance.now() - lastYield >= 16) {
      await yieldAndCheckPause();
      lastYield = performance.now();
    }
    if (compact && !isWhite && best && best.stack.length > 8 && compactor.isIdle()) {
      const compactFloor = getCompactFloor();
      const fineShape = await getFineShape();
      const shouldAbort = () => paused || modeChanged || compactBudgetChanged;
      stats.branch = 'compact';
      stats.attempts++;
      const useClean = lnsConsecutiveFails >= 6 && best.stack.length > 60;
      const improved = useClean
        ? await runCleanResynthesis({
            best,
            fineShape,
            shape,
            pool,
            verifier,
            white: false,
            threshold: blackThreshold,
            minScale: effectiveMinScale,
            maxLeakRatio,
            compactFloor,
            round: cleanRebuildRound++,
            shouldAbort
          })
        : await runShrinkOptimizeHeal({
            best,
            fineShape,
            shape,
            pool,
            verifier,
            white: false,
            threshold: blackThreshold,
            minScale: effectiveMinScale,
            maxLeakRatio,
            compactMaxDropRatio,
            compactFloor,
            round: lnsRound++,
            rankRedundancy: verifier.rankRedundancy,
            shouldAbort
          });
      if (useClean) lnsConsecutiveFails = 0;
      if (improved && !shouldAbort()) {
        improved.result.originalLayerCount = best.result.originalLayerCount;
        best = improved;
        cells = verifier.mask(best);
        lnsConsecutiveFails = 0;
        compactor.reset();
        report({ best: best.result, stats: { ...stats }, diagnostic: { width, height, cells } });
        last = performance.now();
      } else {
        if (!useClean) lnsConsecutiveFails++;
        stats.noGain++;
        if (performance.now() - last > 600) {
          report({ stats: { ...stats } });
          last = performance.now();
        }
      }
      continue;
    }

    stats.branch = incoming ? 'verify' : compact ? 'compact' : 'patch';
    let stack: Pose[] | null;
    let viaPropose = false;
    if (incoming) stack = restoreSeedStack(incoming.decorations, pool, request);
    else if (useFan) {
      const turn = 16 + 12 * fanRound++;
      stats.seed++;
      stack = screenFan(whiteFan(shape, pool[0], maxLayerCount, turn, effectiveMinScale), fanGrid, fanCyanLimit);
    } else if (best) {
      const trial = localTrial(best, stats.seed++, compact);
      stack = trial.stack;
      viaPropose = trial.viaPropose;
    } else continue;
    stats.attempts++;
    const compactFloor = compact ? getCompactFloor() : { cells: undefined, ratio: undefined };
    let checked: Checked | 'limit' | 'outside' | 'color' | 'noGain' | 'empty';
    if (!stack?.length) {
      checked = 'empty';
    } else if (incoming) {
      checked = await verifier.checkSeed(stack, best, compact);
    } else if (compact && best) {
      const pass4x = await verifier.prescreenCompact(stack, best, compactMaxDropRatio, compactFloor.ratio);
      checked = pass4x ? await verifier.check(stack, best, true, compactFloor.cells) : 'noGain';
    } else {
      checked = await verifier.check(stack, best, compact);
    }
    if (typeof checked === 'string') stats[checked]++;
    else if (isWhite && !compact
      ? improvesWhite(checked.result, best?.result, maxLeakRatio)
      : improves(checked.result, best?.result, targetCoverage, compact, maxLeakRatio, minLayerGainCells, compactFloor.ratio)) {
      let accepted = checked;
      // Post-batch free-rider strip: remove newly-prepended layers that contribute
      // virtually zero unique black coverage (and zero sole mask) before committing `best`.
      if (!compact && !isWhite && best && minLayerGainCells > 0 && accepted.stack.length - best.stack.length >= 2) {
        const added = accepted.stack.length - best.stack.length;
        const prepended = accepted.stack.length >= added &&
          best.stack.every((p, i) => accepted.stack[added + i] === p);
        if (prepended) {
          const rep = verifier.rankRedundancy(accepted);
          const minSolid2x = Math.max(4, Math.floor(minLayerGainCells / 16));
          const dropLow = new Set<number>();
          const dropZero = new Set<number>();
          for (let i = 0; i < added; i++) {
            if ((rep.soleMask[i] ?? 0) !== 0) continue;
            const s = rep.soleSolid[i] ?? 0;
            if (s === 0) dropZero.add(i);
            if (s < minSolid2x) dropLow.add(i);
          }
          const prior = best;
          const tryStrip = async (dropSet: Set<number>) => {
            if (!dropSet.size || dropSet.size >= added) return null;
            const trimmed = accepted.stack.filter((_, idx) => !dropSet.has(idx));
            const recheck = await verifier.check(trimmed, prior, false);
            if (
              typeof recheck !== 'string' &&
              improves(recheck.result, prior.result, targetCoverage, false, maxLeakRatio, minLayerGainCells)
            ) {
              return recheck;
            }
            return null;
          };
          const stripped = (await tryStrip(dropLow)) ?? (dropZero.size < dropLow.size ? await tryStrip(dropZero) : null);
          if (stripped) accepted = stripped;
        }
      }
      const prevRatio = best?.result.coveredRatio ?? -1;
      if (compact && best) accepted.result.originalLayerCount = best.result.originalLayerCount;
      best = accepted;
      previousIncomingImproved = !!incoming;
      if (!compact || compactPeakCovered <= 0) {
        compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
      }
      if (best.result.coveredRatio > prevRatio) activeCoverageMs = 0;
      if (compact) compactor.onAccepted(best, viaPropose);
      cells = verifier.mask(best);
      if (best.result.coveredRatio >= targetCoverage) {
        userMode = 'compact';
        stats.mode = 'compact';
      }
      // Publish the validated preview before the next round of gap analysis.
      report({ best: best.result, stats: { ...stats }, diagnostic: { width, height, cells } });
      gaps = compact || best.result.coveredRatio >= targetCoverage ? [] : gapLookups(cells);
      last = performance.now();
    } else stats.noGain++;
    if (performance.now() - last > 600) {
      report({ stats: { ...stats } });
      last = performance.now();
    }
  }
}
