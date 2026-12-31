import { createWhiteBoundaryGrowth } from '../lib/conversion/black-fill-v2/whiteBoundaryGrowth';
import { createThirdFrontier } from '../lib/conversion/black-fill-v2/thirdFrontier';
import { growThirdWave } from '../lib/conversion/black-fill-v2/thirdWave';
import { ThirdBackend } from '../lib/conversion/black-fill-v2/thirdGpu';
import { guardWhite } from '../lib/conversion/black-fill-v2/whiteGuard';
import { whiteSwapTrials } from '../lib/conversion/black-fill-v2/whiteSwap';
import { tuneWhite } from '../lib/conversion/black-fill-v2/whiteBatch';
import { royalLayout, royalScore, refineRoyal } from '../lib/conversion/black-fill-v2/royalOptimize';
import { thirdLayout, concaveLayout, gapCandidates, insertColourRepairs } from '../lib/conversion/black-fill-v2/whiteLayout';
import { contained } from '../lib/conversion/black-fill-v2/compositor';
import { planes, refineThird } from '../lib/conversion/black-fill-v2/thirdOptimize';
import { pruneThird, shortenThirdWave } from '../lib/conversion/black-fill-v2/thirdPrune';
import { solveWhiteFill } from '../lib/conversion/black-fill-v2/whiteFill';
import { createWhiteOpacityPruner } from '../lib/conversion/black-fill-v2/whiteBudget';
import { canRefineResumedBlackBudget, canReuseIndependentBudgetRefinement, canUseAnchoredBudgetRefinement, createBudgetRefiner } from '../lib/conversion/black-fill-v2/budgetRefinement';
import { createDirectedWhiteGrowth, createRoyalDirectedWhiteGrowth, createRoyalWhiteReallocation, createWhiteFringeBatch, createWhiteFringeExchange, createWhiteRunRefinement, improvesWhite, whitePatchSearch } from '../lib/conversion/black-fill-v2/whitePrecision';
import { screenFan, screenSparseWhiteFan, sparseWhiteFanProfile, whiteFan, whiteFanBudget } from '../lib/conversion/black-fill-v2/whiteFan';
import { fringeCandidates, opaqueSeamRepairs, reinforce } from '../lib/conversion/black-fill-v2/fringeRepair';
import { bandSearch, rimFinisher } from '../lib/conversion/black-fill-v2/edgeBands';
import { gapMap, propose } from '../lib/conversion/black-fill-v2/adaptiveFill';
import { buildFineOptShape, runCleanResynthesis, runShrinkOptimizeHeal } from '../lib/conversion/black-fill-v2/cleanRebuild';
import { createCompactor, createCoverageBandReplacement, createCoveragePruner, createFineCoveragePruner, createWeakWhitePruner, pruneZeroCoverageRun } from '../lib/conversion/black-fill-v2/compaction';
import { createVerifier, preservesWhiteCells, improves, precisionGrid, shouldPreferCoarseSeed, type Checked } from '../lib/conversion/black-fill-v2/precision';
import { MAX_LEAK, noExtraArtifacts, visibleCount } from '../lib/conversion/black-fill-v2/qualityValidator';
import { resolveEffectiveMinScale } from '../lib/conversion/black-fill-v2/reachability';
import { analyzeShape } from '../lib/conversion/black-fill-v2/shapeAnalysis';
import { materials, describe as describeMaterial } from '../lib/conversion/black-fill-v2/materialGeometry';
import { restoreSeedStack } from '../lib/conversion/black-fill-v2/solver';
import { ensureBlackFillWasm } from '../lib/conversion/black-fill-v2/wasmKernel';
import { resolveMaxOutsideCyan, shouldUseTightThirdSeed, isNearCentralWhitePocket, hasNarrowWhitePocket } from '../lib/conversion/black-fill-v2/whiteFillGeometry';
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
  const {
    targetCoverage,
    blackThreshold,
    maxLayerCount = Infinity,
    maxLeakRatio = MAX_LEAK,
    stallCompactSeconds = 300,
    minLayerGainCells = 0
  } = request.options;
  const isWhite = !!request.whiteCamp;
  const tightThirdSeed = request.whiteCamp === 'third' && maxLayerCount >= 160 &&
    shouldUseTightThirdSeed(shape, blackThreshold, request.options.concentrateCyan !== false);
  const tightCentralGrowth = tightThirdSeed && maxLayerCount >= 320 && isNearCentralWhitePocket(shape);
  const angularHighGrowth = tightCentralGrowth && maxLayerCount >= 900 && hasNarrowWhitePocket(shape, 1.5);
  const thirdWaveLimit = angularHighGrowth ? Math.min(maxLayerCount, 1999) : maxLayerCount;
  // Preserve the established coarse and all other precision kernels. Only
  // this high-budget angular precision worker loads the proof variant.
  await ensureBlackFillWasm(angularHighGrowth);
  const effectiveMinScale = resolveEffectiveMinScale(request.options.minDecoScale, shape.extent);
  const pool: Material[] = [];
  if (request.whiteCamp) {
    const part = request.parts.find(p => p.code === (request.whiteCamp === 'third' ? 'third_deco_45' : 'royal_deco_47'));
    const m = part && describeMaterial(part, request, 0);
    if (m) pool.push(m);
    if (!m) throw Error('Missing white fill material: ' + request.whiteCamp);
  } else pool.push(...await materials(request, () => undefined));
  const verifier = createVerifier(request, shape, 128, pool, yieldAndCheckPause);
  const { width, height } = verifier.grid;
  // Large exact black rasters yield hundreds of times. A posted task avoids
  // the nested timer clamp while still allowing incoming pause/control messages.
  const yieldChannel = !isWhite && width * height >= 24_000_000 && typeof MessageChannel === 'function'
    ? new MessageChannel() : undefined;
  let resolveYield: (() => void) | undefined;
  if (yieldChannel) yieldChannel.port1.onmessage = () => {
    const resolve = resolveYield;
    resolveYield = undefined;
    resolve?.();
  };
  const cyanLimit = resolveMaxOutsideCyan(blackThreshold, request.whiteCamp === 'third' && request.options.concentrateCyan !== false);
  let lastTightSeedPrune: Checked | undefined;
  let tightWidePruneSource: Checked | undefined;
  let tightWidePruneStep = 0;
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
  const whitePatch = isWhite ? whitePatchSearch(shape, pool, verifier.grid, blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount, request.whiteCamp === 'third', maxLeakRatio) : null;
  const royalWhite = request.whiteCamp === 'royal';
  const frontier = request.whiteCamp === 'third'
    ? createThirdFrontier(shape, verifier.grid, blackThreshold, cyanLimit, maxLayerCount)
    : null;
  const growWhite = royalWhite ? createRoyalDirectedWhiteGrowth : createDirectedWhiteGrowth;
  const whiteGrowth = isWhite ? growWhite(shape, pool[0], blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount, maxLeakRatio) : null;
  const whiteBoundaryGrowth = angularHighGrowth && pool[0]
    ? createWhiteBoundaryGrowth(shape, pool[0], blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount, maxLeakRatio)
    : null;
  let lastBoundaryGrowthSeed = -Infinity;
  let whiteGrowthTurn = 0;
  let whiteGrowthRetry: { current: Checked; rejected: Pose[] } | undefined;
  // The retry is worthwhile only once a dense, clean Third sink exists;
  // earlier seed construction and Royal/dirty cleanup must not pay its cost.
  const canRetryWhiteGrowth = (current: Checked) =>
    isWhite && !royalWhite && current.result.coveredRatio >= 0.60 && current.result.leakSamples === 0;
  let whiteCleanupTurn = 0;
  let lastSevereCleanupSeed = -Infinity;
  let lastFringeBatchSeed = -Infinity;
  let lastCoverageSeed = 0;
  let lastCompactSuccessSeed = 0;
  let lastThirdCompactBatchSeed = -Infinity;
  let consecutiveGrowth = 0;
  let continueGrowth = false;
  const whiteRefinement = isWhite ? createWhiteRunRefinement(shape, request.whiteCamp === 'third', blackThreshold, cyanLimit, effectiveMinScale) : null;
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
    checked => isWhite ? rankForCoverage(checked) : verifier.rankRedundancy(checked),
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
  let rankedCoverage: Checked | undefined;
  let coverageReport: ReturnType<typeof verifier.rankRedundancy>;
  const rankForCoverage = (checked: Checked) => {
    if (rankedCoverage !== checked) {
      coverageReport = verifier.rankRedundancy(checked);
      rankedCoverage = checked;
    }
    return coverageReport;
  };
  const royalReallocate = royalWhite && resumeDecorations?.length && Number.isFinite(maxLayerCount) && maxLayerCount >= 160
    ? createRoyalWhiteReallocation(shape, pool[0], blackThreshold, cyanLimit, effectiveMinScale, maxLayerCount)
    : null;
  const pruneForCoverage = createCoveragePruner(rankForCoverage);
  const weakWhitePrune = royalWhite ? createWeakWhitePruner(rankForCoverage) : null;
  const opacityPrune = royalWhite ? createWhiteOpacityPruner(shape.grid, rankForCoverage) : null;
  let lastOpacityPruneSeed = -Infinity;
  const thirdCompactBatch = isWhite && !royalWhite ? createCoveragePruner(rankForCoverage, 4) : null;
  const fineThirdCompactBatch = thirdCompactBatch
    ? createFineCoveragePruner(rankForCoverage, verifier.rankCandidateRedundancy) : null;
  const fringeBatch = isWhite && !royalWhite && maxLayerCount >= 300 ? createWhiteFringeBatch(verifier.grid, blackThreshold) : null;
  const whiteExchange = isWhite ? createWhiteFringeExchange(verifier.grid, blackThreshold, rankForCoverage) : null;
  const bandReplacement = isWhite ? null : createCoverageBandReplacement(
    rankForCoverage, bandSearch(shape, pool, verifier.grid, false, blackThreshold, effectiveMinScale, minLayerGainCells)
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
  let sparseFanRound = 0;
  let lastSparseFanSeed = 0;
  let fineShapePromise: Promise<typeof shape> | null = null;
  let lnsRound = 0;
  let lnsConsecutiveFails = 0;
  let cleanRebuildRound = 0;
  const getFineShape = () => {
    if (!fineShapePromise) fineShapePromise = buildFineOptShape(request, shape, 128);
    return fineShapePromise;
  };

  const convex=isWhite && planes(shape).length>=3;
  const backend = isWhite && effectiveMinScale===.05 && maxLayerCount>=32 &&
    verifier.grid.total>0 && shape.radius>0 ? new ThirdBackend(state=>{
      stats.thirdDevice=state;
      report({stats:{...stats}});
    }) : undefined;
  const search=backend ? stats.whiteSearch={
    route:convex?'spiral':'concave',round:0
  } as NonNullable<PrecisionStats['whiteSearch']> : undefined;
  const phase=(state:PrecisionStats['thirdGpu'])=>{
    stats.thirdGpu=state;
    report({stats:{...stats}});
  };
  const materialCode=royalWhite?'royal_deco_47':'third_deco_45';
  // An over-coloured layout can still be a useful *private* starting point.
  // It must never overwrite the validated snapshot used by Stop and Apply.
  let repairBase: Checked | undefined;
  let diagnosticVerifier: typeof verifier | undefined;
  function rememberRepair(checked:Checked){
    const r=checked.result;
    if(!search || r.spillSamples || r.verification?.total!==verifier.grid.total)return;
    if(repairBase && r.coveredRatio-4*r.leakRatio<=
        repairBase.result.coveredRatio-4*repairBase.result.leakRatio)return;
    repairBase=checked;
    search.repairCoverage=r.coveredRatio;
    search.repairLeaks=r.leakSamples;
  }
  // Publish an exact snapshot without waiting for the 99% stopping target.
  const publishWhite=async(stack:Pose[],initial=false,prior?:Checked)=>{
    if(!search || modeChanged || !stack.length || stack.length>maxLayerCount ||
      stack.some(p=>p.m.part.code!==materialCode))return;
    phase('checking');
    const checked=initial ? await verifier.checkSeed(stack) : await verifier.check(stack,prior);
    if(modeChanged)return;
    stats.attempts++;
    if(typeof checked==='string'){
      search.rejection=checked;
      if(initial)search.initialFailure=checked;
      // A hard cyan rejection aborts tile evaluation before a mask exists.
      // Finish the raster privately. No result here can reach report/best.
      if(checked==='color' && cyanLimit && !initial && !prior){
        search.rejection='cyan';
        search.cyanRejected=(search.cyanRejected??0)+1;
        diagnosticVerifier??=createVerifier({...request,options:{
          ...request.options,concentrateCyan:false
        }},shape,128,pool,yieldAndCheckPause);
        const diagnostic=await diagnosticVerifier.check(stack);
        if(!modeChanged && typeof diagnostic!=='string')rememberRepair(diagnostic);
      }
      return;
    }
    const r=checked.result;
    search.lastCoverage=r.coveredRatio;
    if(initial)search.initialCoverage=r.coveredRatio;
    if(r.spillSamples || r.leakRatio>maxLeakRatio || r.verification?.total!==verifier.grid.total){
      search.rejection=r.spillSamples?'outside':'color';
      if(!r.spillSamples && r.leakRatio>maxLeakRatio){
        search.tintRejected=(search.tintRejected??0)+1;
        if(!initial)rememberRepair(checked);
      }
      if(initial)search.initialFailure=search.rejection;
      return;
    }
    if(!improvesWhite(r,best?.result,maxLeakRatio)){search.rejection='noGain';return}
    if(prior)search.exchangeGains=(search.exchangeGains??0)+1;
    search.rejection=undefined;
    best=checked;
    cells=verifier.mask(checked);
    compactPeakCovered=r.verification.covered;
    compactor.reset();
    gaps=gapLookups(cells);
    stats.thirdGpu=r.coveredRatio>=.99?'accepted':'running';
    report({best:r,stats:{...stats},diagnostic:{width,height,cells}});
    last=performance.now();
  };
  if(backend && search && !resumeDecorations?.length && userMode==='coverage'){
    phase('preparing');
    const wave=frontier && convex && maxLayerCount>=900 &&
      shouldUseTightThirdSeed(shape,4,request.options.concentrateCyan!==false) &&
      isNearCentralWhitePocket(shape) && hasNarrowWhitePocket(shape,1.5);
    let found=false;
    const core=await solveWhiteFill({
      ...request,mode:'search',searchOffset:0,searchStride:1,
      options:{...request.options,maxLayerCount:wave?maxLayerCount:Math.min(maxLayerCount,120),
        passes:1,precisionSearch:false}
    },{gpuSeed:wave?backend:undefined,onProgress:p=>{found=!!p.best},stop:()=>modeChanged||(!wave&&found)});
    if(core?.decorations.length){
      const seed=restoreSeedStack(core.decorations,pool,request);
      await publishWhite(seed,true);
      // Retain the top of the fan when the lower strokes leak colour.
      // Each smaller prefix is verified independently before publication.
      for(let count=Math.floor(seed.length*.7);!best&&!modeChanged&&count>=4;count=Math.floor(count*.6)){
        await publishWhite(seed.slice(-count));
      }
    }else search.initialFailure='empty';
    if(wave && search.initialCoverage!==undefined && search.initialCoverage<.7)
      search.initialFailure='belowWaveThreshold';
  }
  let oversized:Pose[]|undefined;
  if (resumeDecorations?.length) {
    if (isWhite && resumeDecorations.some(d => d.code !== materialCode))
      throw Error('Expected '+materialCode);
    const restored = restoreSeedStack(resumeDecorations, pool, request);
    if (isWhite && restored.length>maxLayerCount) {
      userMode='coverage';
      stats.mode=userMode;
      if(restored.every(p=>p.sx>=effectiveMinScale && p.sy>=effectiveMinScale && contained(p,shape))) {
        oversized=restored.slice(-2048);
        // Preserve painter order. The top layers hide colour on lower layers.
        if(search)await publishWhite(oversized.slice(-maxLayerCount));
      }
    } else if (restored.length) {
      const checked = await verifier.checkSeed(restored);
      if (typeof checked !== 'string' && (!isWhite || checked.result.leakRatio<=maxLeakRatio)) {
        best = checked;
        compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
        cells = verifier.mask(best);
        if (!isWhite && best.result.coveredRatio >= targetCoverage) userMode = 'compact';
        stats.mode = userMode;
        stats.branch = userMode === 'compact' ? 'compact' : 'patch';
        gaps = userMode === 'compact' ? [] : gapLookups(cells);
        report({ best: best.result, stats: { ...stats }, diagnostic: { width, height, cells } });
        last = performance.now();
      }
    }
  }

  if (search && !best) phase('preparing');

  // The fan is specific to the slanted white lip of the third-camp material.
  // Larger grids use a smaller screening buffer, never a smaller acceptance grid.
  const allowFan = request.whiteCamp === 'third' && !!pool.length;
  const fanGrid = allowFan && width * height > 4_000_000 ? precisionGrid(shape, 4) : verifier.grid;
  let budgetRefiner: ReturnType<typeof createBudgetRefiner> | undefined;
  const tightBlackBudget = (current: Checked) =>
    !isWhite && maxLayerCount <= 64 && current.stack.length === maxLayerCount &&
    current.result.coveredRatio < 0.9;
  const hasResume = !!resumeDecorations?.length;
  let triedThirdRebuild = false;
  let triedThirdPrune = false;
  let triedThirdTail = false;
  let polishedRoyal = false;
  const thirdCheckpoint = async () => {
    await yieldAndCheckPause();
    if (performance.now() - last > 600) {
      report({ stats: { ...stats } });
      last = performance.now();
    }
    return !modeChanged;
  };
  let waveRound = 0;
  let nextWaveSeed = 0;
  const highFullBlackBudget = (current: Checked) =>
    canRefineResumedBlackBudget(request, hasResume, current.stack.length, current.result.coveredRatio);
  const localTrial = async (current: Checked, seed: number, compact: boolean): Promise<{ stack: Pose[] | null; viaPropose: boolean; coveragePrune?: boolean; strictCoverageTrial?: boolean; whiteRunTrial?: boolean; whiteGrowthTrial?: boolean; weakWhiteTrial?: boolean }> => {
    const stack = current.stack;
    // Resume and irregular outlines already have a verified layout. Try a
    // bounded GPU refit before the existing growth/compact proposals.
    if(royalWhite && !polishedRoyal && stats.thirdGpu!=='accepted' &&
       stack.length>=32 && effectiveMinScale===.05 && blackThreshold===16){
      polishedRoyal=true;
      const gpu=new ThirdBackend(state=>{stats.thirdDevice=state});
      try{
        const budget=compact?stack.length-1:stack.length;
        const trial=await refineRoyal(shape,verifier.grid,pool[0],stack,budget,
          thirdCheckpoint,royalScore(verifier.grid,pool[0],gpu),true);
        if(trial)return {stack:trial,viaPropose:false,strictCoverageTrial:true};
      }finally{gpu.close()}
    }
    if (whiteGrowthRetry) {
      const retry = whiteGrowthRetry;
      whiteGrowthRetry = undefined;
      if (!compact && retry.current === current) {
        const trial = whiteGrowth?.retry(stack, retry.rejected);
        if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteGrowthTrial: true };
      }
    }
    if (compact) {
      if (frontier && current.result.coveredRatio >= .99 && stack.length > 1) {
        // A dense core cannot be removed one piece at a time when its
        // neighbours rely on it to hide cyan. Rebuild the whole candidate
        // privately, then apply the same exact checks as lossless pruning.
        if (!triedThirdRebuild && stack.length > 900) {
          triedThirdRebuild = true;
          const limit = Math.min(stack.length - 1, thirdWaveLimit);
          const core = await solveWhiteFill({
            ...request, mode:'search', searchOffset:0, searchStride:1,
            options:{ ...request.options, passes:1, precisionSearch:false }
          }, { stop: () => modeChanged });
          if (modeChanged) return { stack:null, viaPropose:false };
          if (core && core.decorations.length < limit) {
            const base = restoreSeedStack(core.decorations, pool, request);
            if (base.length) {
              const trial = await growThirdWave(shape, verifier.grid, pool[0], base,
                effectiveMinScale, limit, thirdCheckpoint);
              if (trial) return { stack:trial, viaPropose:false, coveragePrune:true };
            }
          }
        }
        if (!triedThirdPrune) {
          triedThirdPrune = true;
          const trial = await pruneThird(stack, verifier.grid, thirdCheckpoint);
          if (trial) return { stack:trial, viaPropose:false, coveragePrune:true };
        }
      }
      // Reclaim a small consecutive overdrawn run only in compact mode.
      // Pruning a growing sink too early can block subsequent white bands.
      // On a mature strict central sink, try a longer already overdrawn
      // tail, with bounded smaller fallbacks on exact rejection. The exact
      // pixel/artifact lock is identical and a rejected batch is never kept.
      if (tightCentralGrowth && compactMaxDropRatio <= 0 && stack.length >= 500 &&
          current.result.coveredRatio >= 0.65) {
        if (tightWidePruneSource !== current) {
          tightWidePruneSource = current;
          tightWidePruneStep = 0;
        }
        if (tightWidePruneStep < 2) {
          const batch = tightWidePruneStep++ === 0 ? 10 : 8;
          const trial = pruneZeroCoverageRun(current, rankForCoverage(current), batch);
          if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
          tightWidePruneStep = 2;
        }
      }
      if (tightThirdSeed && compactMaxDropRatio <= 0 && stack.length >= 160 && lastTightSeedPrune !== current) {
        lastTightSeedPrune = current;
        const trial = pruneZeroCoverageRun(current, rankForCoverage(current));
        if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
      }
      // A bounded group of zero-unique Third layers can be removed together
      // before the ordinary disjoint compactor queue. Keep the strict exact
      // pixel gate and run the usual fallback after a failed proposal.
      if (thirdCompactBatch && stack.length >= 200 && compactMaxDropRatio <= 0 &&
        seed - lastThirdCompactBatchSeed >= 4 &&
        (lastThirdCompactBatchSeed === -Infinity || seed - lastCompactSuccessSeed >= 4)) {
        lastThirdCompactBatchSeed = seed;
        const trial = (current.result.leakSamples === 0 ? fineThirdCompactBatch?.(current) : null)
          ?? thirdCompactBatch(current);
        if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
      }
      if (opacityPrune && compactMaxDropRatio <= 0 && stack.length >= 160 &&
        current.result.coveredRatio >= 0.30 && current.result.leakSamples === 0 &&
        (lastCompactSuccessSeed > 0 || seed >= 32) && seed - lastOpacityPruneSeed >= 4) {
        lastOpacityPruneSeed = seed;
        const trial = opacityPrune(current);
        if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
      }
      if (weakWhitePrune && compactMaxDropRatio <= 0 && seed - lastCompactSuccessSeed >= 16) {
        const trial = weakWhitePrune(current);
        if (trial) return { stack: trial, viaPropose: false, coveragePrune: true, weakWhiteTrial: true };
      }
      const batched = compactor.next(current);
      if (batched) return { stack: batched, viaPropose: compactor.getStage() === 'absorb' };
      return { stack: propose(stack, shape, pool, null, seed, maxLayerCount, isWhite, blackThreshold, effectiveMinScale), viaPropose: true };
    }
    // Keep the verified incumbent available to Stop and Apply. Near a hard
    // cap, leave the last few slots to individual frontier repairs.
    if (frontier && maxLayerCount - stack.length >= 64 && seed >= nextWaveSeed &&
        current.result.leakRatio <= maxLeakRatio && current.result.coveredRatio < .99 &&
        (current.result.coveredRatio >= .7 || (seed >= 12 && current.result.coveredRatio >= .5))) {
      nextWaveSeed = seed + 12;
      const trial = await growThirdWave(shape, verifier.grid, pool[0], stack, effectiveMinScale,
        thirdWaveLimit, thirdCheckpoint, waveRound++ * 17);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    if (frontier && current.result.coveredRatio >= .30 && seed % 3 !== 2) {
      const trial = frontier(current, cells);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    if (royalReallocate && stack.length === maxLayerCount && current.result.coveredRatio >= 0.30 &&
      current.result.leakSamples === 0 && seed % 6 === 0) {
      const trial = royalReallocate(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, weakWhiteTrial: true };
    }
    // At a tight budget, a verified lossless removal frees a slot for a
    // larger useful patch. Do not abandon coverage mode while doing so.
    if (Number.isFinite(maxLayerCount) && stack.length >= Math.max(8, maxLayerCount - 3) && seed % 8 === 0) {
      const trial = pruneForCoverage(current);
      if (trial) return { stack: trial, viaPropose: false, coveragePrune: true };
    }
    if (bandReplacement && stack.length === maxLayerCount && seed % 4 === 2) {
      const trial = bandReplacement(current, cells);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    // At a scarce full budget, prioritize coarse-ranked single-layer
    // expansion over unguided random edits. Never change the hard cap or
    // accept a result with more visible defects.
    if ((tightBlackBudget(current) && seed % 2 === 1) || (highFullBlackBudget(current) && seed % 4 === 1)) {
      budgetRefiner ??= createBudgetRefiner(
        await buildFineOptShape(request, shape, 160), blackThreshold, effectiveMinScale,
        highFullBlackBudget(current) && canReuseIndependentBudgetRefinement(current.result, maxLeakRatio),
        canUseAnchoredBudgetRefinement(request, hasResume, current.stack, current.result.coveredRatio)
      );
      const trial = budgetRefiner(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    if (whiteExchange && seed % 8 === 6 && (stack.length >= maxLayerCount - 3 ||
      current.result.leakRatio > maxLeakRatio)) {
      const trial = whiteExchange(current, cells);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    const needsCleanup = current.result.leakRatio > maxLeakRatio;
    if (fringeBatch && needsCleanup && current.result.leakRatio > maxLeakRatio * 1.5 &&
      stack.length >= 180 && !continueGrowth && seed - lastCoverageSeed >= 4 &&
      seed - lastFringeBatchSeed >= 2) {
      lastFringeBatchSeed = seed;
      const trial = fringeBatch(current, cells, maxLayerCount - stack.length);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteRunTrial: true };
    }
    // Retry a constructive band promptly when a large dirty Third sink
    // stalls. Alternate with normal local edits after a rejected trial.
    const severeCleanupReady = !royalWhite && needsCleanup && maxLayerCount >= 300 &&
      stack.length >= 64 && current.result.leakRatio > maxLeakRatio * 1.5 &&
      (continueGrowth || seed - lastSevereCleanupSeed >= 2);
    if (!severeCleanupReady && whiteRefinement && seed % 4 === 2 && (request.whiteCamp === 'third' || stack.length >= maxLayerCount - 3)) {
      const trial = whiteRefinement(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteRunTrial: true };
    }
    // Keep the near-tolerance cleanup path and allow a short chain of
    // strictly cleaner, independently verified growth bands.
    const cleanupEligible = !royalWhite && needsCleanup && (severeCleanupReady || continueGrowth ||
      (current.result.leakRatio <= maxLeakRatio * 1.5 &&
        current.result.leakSamples >= (current.result.verification?.covered ?? Infinity) * 0.02 &&
        seed - lastCoverageSeed >= 8));
    // The larger Royal blocks need an established sink and room for a
    // complete band; keep smaller-budget and initial search paths intact.
    if (whiteBoundaryGrowth && current.result.coveredRatio >= .70 && !needsCleanup &&
      seed - lastCoverageSeed >= 2 && seed - lastBoundaryGrowthSeed >= 3) {
      lastBoundaryGrowthSeed = seed;
      const trial = whiteBoundaryGrowth(current);
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true };
    }
    const royalGrowthReady = !royalWhite || (stack.length >= 64 &&
      (continueGrowth || seed - lastCoverageSeed >= 4));
    const tightGrowthReady = tightCentralGrowth && stack.length >= 320 && current.result.coveredRatio >= 0.23 &&
      !needsCleanup && seed % 4 === 0;
    if (whiteGrowth && royalGrowthReady && (severeCleanupReady || continueGrowth || tightGrowthReady || seed % 8 === 4) &&
      maxLayerCount - stack.length >= (royalWhite ? 32 : 16) && (!needsCleanup || cleanupEligible)) {
      continueGrowth = false;
      if (severeCleanupReady) lastSevereCleanupSeed = seed;
      const trial = needsCleanup
        ? whiteGrowth(stack, whiteCleanupTurn++, true, severeCleanupReady)
        : whiteGrowth(stack, whiteGrowthTurn++, false, false, canRetryWhiteGrowth(current));
      if (trial) return { stack: trial, viaPropose: false, strictCoverageTrial: true, whiteGrowthTrial: true };
    }
    continueGrowth = false;
    consecutiveGrowth = 0;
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
    await new Promise<void>(resolve => {
      if (yieldChannel) {
        resolveYield = resolve;
        yieldChannel.port2.postMessage(null);
      } else setTimeout(resolve, 0);
    });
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
      lastCompactSuccessSeed = stats.seed;
      previousIncomingImproved = false;
      consecutiveGrowth = 0;
      continueGrowth = false;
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

    const reachedTarget = !isWhite && !!(best && best.result.coveredRatio >= targetCoverage);
    if (!isWhite && !reachedTarget && best && userMode === 'coverage' && stallCompactSeconds > 0) {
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
    // Give the full-budget incumbent a bounded local search before the
    // rebuild branch continues the outer loop. Never use a rejected seed.
    // The full-stack shaders index 2048 poses. Larger stacks continue via
    // incremental growth and patching, with the user's actual output limit.
    const fitsWhiteBatch = !best || best.stack.length < 2048;
    if(!compact && backend && search && !modeChanged && best && best.stack.length<=2048 &&
        best.stack.length===maxLayerCount && best.result.coveredRatio<.99 &&
        search.exchangeRound!==search.round){
      search.exchangeRound=search.round;
      phase('running');
      const scorer=royalWhite?royalScore(verifier.grid,pool[0],backend)
        :backend.scorer(verifier.grid,pool[0],maxLayerCount);
      if(maxLayerCount===500 && effectiveMinScale===.05){
        const tuned=await tuneWhite(best.stack,shape,verifier.grid,backend,thirdCheckpoint,search.round);
        if(tuned&&!modeChanged)await publishWhite(tuned);
        if(best.result.coveredRatio>=.99){triedThirdRebuild=true;backend.close();continue}
        if(modeChanged)continue;
        phase('running');
      }
      // Move the overlapping strokes together before exchanging individual
      // donors. Keep the incumbent until the original verifier accepts a gain.
      if(best.result.coveredRatio>=.7 && search.round%2===0){
        const preview=async(trial:Pose[])=>{
          await publishWhite(trial);
          if(!modeChanged && stats.thirdGpu!=='accepted')phase('running');
        };
        const trial=royalWhite
          ? await refineRoyal(shape,verifier.grid,pool[0],best.stack,maxLayerCount,
            thirdCheckpoint,scorer,false,preview,false,'balance')
          : await refineThird(shape,verifier.grid,pool[0],best.stack,maxLayerCount,
            thirdCheckpoint,scorer,true,preview,false,'balance');
        if(!modeChanged && trial && best.result.coveredRatio<.99)await publishWhite(trial);
      }
      let stalls=0;
      for(let i=0;i<16 && !modeChanged && best.result.coveredRatio<.99;i++){
        const prior:Checked=best;
        const trials=await whiteSwapTrials(prior.stack,shape,verifier.grid,cells,scorer,
          search.round*16+i,thirdCheckpoint,backend);
        for(const trial of trials){
          if(modeChanged)break;
          search.exchangeTrials=(search.exchangeTrials??0)+1;
          await publishWhite(trial,false,prior);
          if(best!==prior)break;
        }
        stalls=best===prior?stalls+1:0;
        if(best.result.coveredRatio>=.99 || stalls>=2)break;
      }
      if(best.result.coveredRatio>=.99){triedThirdRebuild=true;backend.close()}
      continue;
    }
    // Keep the old wave when its seed is usable. Otherwise rebuild from
    // the outline; a weak preview never disables acceleration.
    if (!compact && backend && search && !modeChanged && fitsWhiteBatch &&
        (!best || best.result.coveredRatio<.99) && (!hasResume || stats.attempts>0 || !best)) {
      const budget=maxLayerCount;
      const attempt=search.round++;
      const wave=!!frontier && convex && !attempt && best && best.result.coveredRatio>=.7 &&
        best.result.leakRatio<=maxLeakRatio && budget>=600;
      search.route=wave?'wave':convex?'spiral':'concave';
      phase('preparing');
      const turn=2.399963+(attempt%37)*.00001+Math.floor(attempt/37)*.000001;
      const m=pool[0];
      const incumbent=repairBase && (!best || attempt%2===1 ||
        repairBase.result.coveredRatio>best.result.coveredRatio) ? repairBase : best;
      // Alternate private compression and fresh layouts on the same GPU.
      const compress=!!oversized && attempt%4===0;
      const repair=!compress && !!incumbent && !wave && attempt%5!==0 && !(oversized && attempt%4===1);
      search.repairSource=compress?'resume':!repair?'fresh':incumbent===repairBase?'private':'preview';
      let source:Pose[];
      if(compress && oversized)source=oversized;
      else if(wave && best){
        source=await growThirdWave(shape,verifier.grid,m,best.stack,effectiveMinScale,
          1999,thirdCheckpoint,0,backend)??best.stack;
      }else if(!convex)source=concaveLayout(shape,m,attempt);
      else if(royalWhite)source=royalLayout(shape,m,1210,turn);
      else source=thirdLayout(shape,m,1400,turn);
      if(repair && incumbent){
        const extra=attempt%4===3?440:650;
        const mask=verifier.mask(incumbent);
        const base=insertColourRepairs(incumbent.stack,shape,verifier.grid,mask,Math.min(160,2048-incumbent.stack.length));
        source=gapCandidates(source,verifier.grid,mask,
          Math.min(extra+incumbent.stack.length-base.length,2048-base.length)).concat(base);
      }
      if(modeChanged)continue;
      if(source.length){
        phase('running');
        const preview=async (trial:Pose[])=>{
          await publishWhite(trial);
          if(!modeChanged && stats.thirdGpu!=='accepted')phase('running');
        };
        // Keep high-density intermediate layouts private. The foreground
        // prefix can already be valid before a later cut exposes colour.
        const ladder=budget>=300 && (compress || (!convex && !attempt) || attempt%5===4);
        const protectedCut=async(input:Pose[])=>{
          const scorer=royalWhite ? royalScore(verifier.grid,m,backend)
            : backend.scorer(verifier.grid,m,input.length);
          const guarded=await guardWhite(input,budget,scorer,thirdCheckpoint);
          if(!guarded || modeChanged)return;
          await preview(guarded);
          if(modeChanged || stats.thirdGpu==='accepted')return;
          const polished=royalWhite
            ? await refineRoyal(shape,verifier.grid,m,guarded,budget,thirdCheckpoint,
              scorer,false,undefined,false,'polish')
            : await refineThird(shape,verifier.grid,m,guarded,budget,thirdCheckpoint,
              scorer,true,undefined,false,'polish');
          if(polished && !modeChanged)await preview(polished);
        };
        const refine=(input:Pose[],count:number,step:boolean)=>royalWhite
          ? refineRoyal(shape,verifier.grid,m,input,count,thirdCheckpoint,
            royalScore(verifier.grid,m,backend),false,undefined,false,step?'step':false)
          : refineThird(shape,verifier.grid,m,input,count,thirdCheckpoint,
            backend.scorer(verifier.grid,m,input.length),true,undefined,false,step?'step':false);
        if(ladder && source.length>budget){
          // Concave royal layouts may already lose their colour mask at
          // the first 999 -> 800 cut. Try protecting that mask immediately.
          const guardAt=royalWhite&&!convex?999:600;
          for(const goal of [999,800,700,600,500,400]){
            if(goal<=budget || goal>source.length)continue;
            if(goal<source.length){
              const next=await refine(source,goal,goal!==999);
              if(!next || modeChanged)break;
              source=next;
              await preview(source.slice(-budget));
            }
            if(modeChanged || stats.thirdGpu==='accepted')break;
            // Always retain source for the independent original trajectory.
            if(goal===guardAt)await protectedCut(source);
            if(modeChanged || (best && best.result.coveredRatio>=.99))break;
          }
          if(modeChanged)continue;
          if(stats.thirdGpu==='accepted'){
            triedThirdRebuild=true;
            repairBase=undefined;
            backend.close();
            continue;
          }
        }
        const count=Math.min(source.length,budget);
        const staged=compress || attempt%2===1;
        const candidate=ladder ? await refine(source,count,true) : royalWhite
          ? await refineRoyal(shape,verifier.grid,m,source,count,thirdCheckpoint,
            royalScore(verifier.grid,m,backend),false,preview,repair,staged)
          : await refineThird(shape,verifier.grid,m,source,count,thirdCheckpoint,
            backend.scorer(verifier.grid,m,source.length),!wave,preview,repair,staged);
        if(modeChanged)continue;
        if(candidate){
          await publishWhite(candidate);
          // Removing a buried layer can expose colour on the layers behind
          // it. Test intact top prefixes instead, never publishing a guess.
          if((search.rejection==='color'||search.rejection==='cyan') && (!best || best.result.coveredRatio<.7)){
            for(const fraction of [.85,.65,.45]){
              if(modeChanged)break;
              await publishWhite(candidate.slice(-Math.ceil(candidate.length*fraction)));
              if(!search.rejection)break;
            }
          }
        }
        else search.rejection='geometry';
        if(best && best.result.coveredRatio>=.99){
          if(stats.thirdGpu!=='accepted')phase('accepted');
          triedThirdRebuild=true;
          repairBase=undefined;
          backend.close();
        }
        continue;
      }
      search.rejection='empty';
      phase('fallback');
      await yieldAndCheckPause();
    }
    // Keep searching after 99%, but spend further Third trials on removing
    // redundant layers instead of accumulating ever smaller improvements.
    const trimThird = !compact && !!frontier && !!best && best.result.coveredRatio >= .99;
    if (trimThird && best && triedThirdPrune && !triedThirdTail) {
      triedThirdTail = true;
      const shorter = await shortenThirdWave(best, verifier, thirdCheckpoint);
      if (!modeChanged && shorter !== best) {
        best = shorter;
        cells = verifier.mask(best);
        compactPeakCovered = best.result.verification!.covered;
        compactor.reset();
        gaps = gapLookups(cells);
        report({ best: best.result, stats: { ...stats }, diagnostic: { width, height, cells } });
      }
      continue;
    }
    if (compact) userMode = 'compact';
    stats.mode = compact ? 'compact' : 'coverage';
    // After an accepted black seed, don't spend an expensive local raster
    // trial on a still-partial preview if a materially stronger coarse seed
    // already arrived. Once it fails or the gap is small, alternate as before.
    const preferIncoming = shouldPreferCoarseSeed(isWhite, previousIncomingImproved, best?.result.coveredRatio, pending?.coveredRatio);
    const rawIncoming = compact || trimThird || (best && stats.branch === 'verify' && !preferIncoming) ? undefined : pending;
    previousIncomingImproved = false;
    if (rawIncoming || compact) pending = undefined;
    const incoming = (!isWhite && best && rawIncoming && rawIncoming.coveredRatio <= best.result.coveredRatio)
      ? undefined
      : rawIncoming;
    const sparseProfile = allowFan && !incoming && !compact && stats.attempts > 0
      ? sparseWhiteFanProfile(maxLayerCount, sparseFanRound) : undefined;
    const useSparseFan = !!sparseProfile && (sparseFanRound === 0 ||
      stats.seed - Math.max(lastCoverageSeed, lastSparseFanSeed) >= 12);
    const useFan = allowFan && !incoming && !compact && !trimThird && stats.attempts > 0 &&
      (useSparseFan || fanRound === 0 || (best && stats.seed % 384 === 383));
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
    let coveragePrune = false;
    let strictCoverageTrial = false;
    let whiteRunTrial = false;
    let whiteGrowthTrial = false;
    let weakWhiteTrial = false;
    if (incoming) {
      stack = isWhite && incoming.decorations.some(d => d.code !== materialCode)
        ? [] : restoreSeedStack(incoming.decorations, pool, request);
      // Restore reference identity for the unchanged upper suffix. Exact
      // material and transform equality is sufficient; never alias changed
      // poses or a different stacking order.
      if (angularHighGrowth && best && best.stack.length >= 550) {
        for (let i = stack.length - 1, j = best.stack.length - 1; i >= 0 && j >= 0; i--,j--) {
          const p = stack[i], q = best.stack[j];
          if (p.m !== q.m || p.x !== q.x || p.y !== q.y || p.sx !== q.sx || p.sy !== q.sy ||
              p.deg !== q.deg || p.cos !== q.cos || p.sin !== q.sin) break;
          stack[i] = q;
        }
      }
    }
    else if (useFan) {
      if (useSparseFan && sparseProfile) {
        sparseFanRound++;
        lastSparseFanSeed = stats.seed++;
        const draftBudget = Math.min(maxLayerCount, sparseProfile.budget);
        stack = screenSparseWhiteFan(shape, pool[0], draftBudget, effectiveMinScale, sparseProfile,
          fanGrid, blackThreshold, cyanLimit, fanCyanLimit, sparseFanRound === 1);
      } else {
        const draftBudget = whiteFanBudget(maxLayerCount, best?.stack.length ?? 0, fanRound);
        const turn = 16 + 12 * fanRound++;
        stats.seed++;
        stack = screenFan(whiteFan(shape, pool[0], draftBudget, turn, effectiveMinScale), fanGrid, fanCyanLimit);
      }
    } else if (best) {
      const trial = await localTrial(best, stats.seed++, compact || trimThird);
      stack = trial.stack;
      viaPropose = trial.viaPropose;
      coveragePrune = trimThird || trial.coveragePrune === true;
      // Once a scarce full-budget preview is established, other local
      // trials must respect the same artifact baseline as the ranked edits.
      strictCoverageTrial = trial.strictCoverageTrial === true || (!compact && tightBlackBudget(best));
      whiteRunTrial = trial.whiteRunTrial === true;
      whiteGrowthTrial = trial.whiteGrowthTrial === true;
      weakWhiteTrial = trial.weakWhiteTrial === true;
    } else continue;
    stats.attempts++;
    const compactFloor = compact ? getCompactFloor() : { cells: undefined, ratio: undefined };
    // All of these trials already reject extra visible artifacts after the
    // exact check. Let the tile verifier abandon an impossible candidate early.
    const protectTightWhite = !compact && tightCentralGrowth && best &&
      best.result.coveredRatio >= 0.23 && best.result.leakRatio <= maxLeakRatio;
    const strictWhiteArtifacts = maxLayerCount >= 900 && !!protectTightWhite;
    // Like tail trimming, a Third rebuild crossing the layer budget can
    // spend excess coverage above 99%. Explicit compact mode keeps its floor.
    const budgetTrim = trimThird && angularHighGrowth && best?.result.verification && stack &&
      best.stack.length > thirdWaveLimit && stack.length <= thirdWaveLimit;
    let checked: Checked | 'limit' | 'outside' | 'color' | 'noGain' | 'empty';
    if (!stack?.length) {
      checked = 'empty';
    } else if (incoming) {
      checked = await verifier.checkSeed(stack, best, compact, strictWhiteArtifacts);
    } else if (budgetTrim && best && best.result.verification) {
      const { total } = best.result.verification;
      checked = await verifier.check(stack, best, true, Math.ceil(total*.99));
      if (typeof checked !== 'string' && (checked.result.verification?.total !== total ||
          checked.result.coveredRatio < .99 || checked.result.spillSamples ||
          checked.result.leakSamples > best.result.leakSamples ||
          checked.result.largestLeakArea > best.result.largestLeakArea ||
          checked.result.backgroundLoss > best.result.backgroundLoss ||
          visibleCount(checked.result) > visibleCount(best.result))) checked = 'noGain';
    } else if (coveragePrune && best) {
      checked = await verifier.check(stack, best, true, best.result.verification?.covered);
    } else if (compact && best) {
      const pass4x = await verifier.prescreenCompact(stack, best, compactMaxDropRatio, compactFloor.ratio);
      checked = pass4x ? await verifier.check(stack, best, true, compactFloor.cells) : 'noGain';
    } else {
      checked = await verifier.check(stack, best, compact, undefined, strictWhiteArtifacts);
    }
    // In the high-coverage full-budget stage, do not let a subsequent
    // ordinary proposal undo the artifact protection of ranked refinement.
    if (!budgetTrim && (coveragePrune || strictCoverageTrial || protectTightWhite || (!compact && best && highFullBlackBudget(best))) &&
      best && typeof checked !== 'string' &&
      (!noExtraArtifacts(best.result, checked.result) || visibleCount(checked.result) > visibleCount(best.result) ||
        (whiteRunTrial && best.result.leakSamples > 0 && checked.result.leakSamples >= best.result.leakSamples) ||
        (whiteGrowthTrial && best.result.leakRatio > maxLeakRatio && checked.result.leakRatio > maxLeakRatio &&
          (royalWhite || checked.result.leakSamples >= best.result.leakSamples)))) checked = 'noGain';
    if (weakWhiteTrial && best && typeof checked !== 'string' && !preservesWhiteCells(best, checked)) checked = 'noGain';
    if (isWhite && typeof checked!=='string' && checked.result.leakRatio>maxLeakRatio) checked='color';
    if (typeof checked === 'string') {
      if (whiteGrowthTrial) {
        consecutiveGrowth = 0;
        if (!compact && best && canRetryWhiteGrowth(best) && stack) {
          whiteGrowthRetry = { current: best, rejected: stack };
        }
      }
      stats[checked]++;
    }
    else if (budgetTrim || (isWhite && !compact
      ? improvesWhite(checked.result, best?.result, maxLeakRatio)
      : improves(checked.result, best?.result, targetCoverage, compact, maxLeakRatio, minLayerGainCells, compactFloor.ratio))) {
      let accepted = checked;
      // Post-batch free-rider strip: remove newly-prepended layers that contribute
      // virtually zero unique black coverage (and zero sole mask) before committing `best`.
      if (!compact && !isWhite && best && minLayerGainCells > 0 && accepted.stack.length - best.stack.length >= 2) {
        const added = accepted.stack.length - best.stack.length;
        const prepended = accepted.stack.length >= added &&
          best.stack.every((p, i) => accepted.stack[added + i] === p);
        if (prepended) {
          const rep = verifier.rankRedundancy(accepted, added);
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
      if (whiteGrowthTrial) {
        consecutiveGrowth++;
        continueGrowth = consecutiveGrowth < 3;
      } else {
        consecutiveGrowth = 0;
        continueGrowth = false;
      }
      previousIncomingImproved = !!incoming;
      if (trimThird) compactor.onAccepted(best, viaPropose);
      if (!compact || compactPeakCovered <= 0) {
        compactPeakCovered = Math.max(compactPeakCovered, best.result.verification?.covered ?? 0);
      }
      if (best.result.coveredRatio > prevRatio) {
        activeCoverageMs = 0;
        lastCoverageSeed = stats.seed;
      }
      if (compact) {
        lastCompactSuccessSeed = stats.seed;
        if (weakWhiteTrial) compactor.reset();
        else compactor.onAccepted(best, viaPropose);
      }
      cells = verifier.mask(best);
      if (!isWhite && best.result.coveredRatio >= targetCoverage) {
        userMode = 'compact';
        stats.mode = 'compact';
      }
      // Publish the validated preview before the next round of gap analysis.
      report({ best: best.result, stats: { ...stats }, diagnostic: { width, height, cells } });
      gaps = compact || (!isWhite && best.result.coveredRatio >= targetCoverage) ? [] : gapLookups(cells);
      last = performance.now();
    } else stats.noGain++;
    if (performance.now() - last > 600) {
      report({ stats: { ...stats } });
      last = performance.now();
    }
  }
}
