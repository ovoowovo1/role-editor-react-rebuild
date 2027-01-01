import { spendBudget, type BudgetEvent } from './budgetRepair';
import { solveWhiteFill } from './whiteFill';
import { patchFit, repairJointNeighbors, sealRimUnderlay } from './patchFit';
import { LineHistory, repairLines } from './lineRepair';
import { neighborhoodSize, rebuildNeighborhood, type NeighborhoodEvent } from './neighborhood';
import { guardedNeighborhood, type Screening } from './guardedNeighborhood';
import { rebuildRim } from './rebuildRim';
import { rimGaps, rimPoses } from './rimSearch';
import { insertGapPatches } from './gapPatch';
import { relocateStroke } from './relocateStroke';
import { trainedRanker } from './ranker';
import { graphSearch, type Ranker } from './occlusionGraph';
import { contourFit } from './contourFit';
import { exploreLayouts, fitPrior } from './globalSearch';
import { backdrop } from './backdrop';
import { MAX_POSITION_RANGE } from '../../../constants/editor';
import { searchLayouts } from './beamSearch';
import { place } from './compositor';
import { closingBases, layoutDictionary } from './layoutGenerator';
import { optimizeLayout, repack, redistribute, sealBackdrop } from './layoutOptimizer';
import { compactLayout } from './losslessOptimizer';
import { describe as describeMaterial, materials, rimSpecialistMaterials } from './materialGeometry';
import { contract } from './occlusionPlanner';
import { verifiedDiagnostic, visibleCount, diagnostic, lossless, noExtraArtifacts, validator, type Verified } from './qualityValidator';
import { analyzeShape } from './shapeAnalysis';
import { buildResampledFineShape, createSolverProgressRunner, refineSolverShape, resolveSolverLayerCap } from './solverSetup';
import { ensureBlackFillWasm, getBlackFillWasmSync } from './wasmKernel';
import type { DecorationLayer } from '../../../types/role';
import type { BlackFillV2Progress, BlackFillV2Result, Checkpoint, FillRequest, Grid, Material, Phase, Pose, Shape } from './types';

export interface SearchControl {
  onBudgetTrial?: (event: BudgetEvent) => void;
  onVerified?: (v: Verified) => void;
  /** Opt-in repair experiment. No editor default changes. */
  neighborhood?: {
    guarded?: boolean;
    onScreen?: (reason: Screening) => void;
    onTrial?: (event: NeighborhoodEvent) => void;
  };
  repairRounds?: number;
  experimentalLines?: boolean;
  /** Offline comparison only. Not exposed by the worker protocol. */
  baselineV2?: boolean;
  /** Isolated ablations for the offline benchmark. */
  graphOnly?: boolean;
  disableModel?: boolean;
  ranker?: Ranker;
  variant?: 'v3' | 'prior' | 'global' | 'full';
  signal?: AbortSignal;
  onProgress?: (p: BlackFillV2Progress) => void;
  stop?: () => boolean;
  offset?: number;
  stride?: number;
}

/** Royal's black materials can grow a denser initial unlimited beam when
 * the coloured core has enough pocket area to close the inner sequence.
 * Keep small pockets, finite caps, mixed camps, underlays, and offline
 * ablations on the existing working window. */
export function initialBlackWorkingBudget(
  request: Pick<FillRequest, 'parts' | 'underlay' | 'options'>,
  shape: Pick<Shape, 'grid'>,
  control: Pick<SearchControl, 'baselineV2' | 'variant' | 'graphOnly' | 'disableModel'> = {}
): number {
  const { preferredLayerCount, maxLayerCount } = request.options;
  if (Number.isFinite(preferredLayerCount)) return Math.max(1, Math.round(preferredLayerCount));
  if (maxLayerCount !== undefined || request.underlay?.length || control.baselineV2 || control.variant || control.graphOnly || control.disableModel) return 40;
  const royalOnly =
    request.parts.some(part => part.code.startsWith('royal_')) &&
    request.parts.every(part => part.code.startsWith('royal_') || part.code.startsWith('xmas_deco_'));
  if (!royalOnly) return 40;
  let dumpCells = 0;
  for (const zone of shape.grid.zone) if (zone === 2) dumpCells++;
  const share = dumpCells / Math.max(1, shape.grid.total + dumpCells);
  return share >= 0.02 ? 120 : share >= 0.01 ? 80 : 40;
}

/** A partial diagnostic is never a candidate for application. */
export async function solveBlackFill(request: FillRequest, control: SearchControl = {}): Promise<BlackFillV2Result | null> {
  if (request.whiteCamp) return solveWhiteFill(request, control);
  if (request.mode === 'repair' && request.seedDecorations?.length) return repairBlackFill(request, request.seedDecorations, control);
  return search(request, control, undefined, control.offset ?? request.searchOffset ?? 0, control.stride ?? request.searchStride ?? 1);
}

export function restoreSeedStack(seed: readonly DecorationLayer[], pool: readonly Material[], request: FillRequest): Pose[] {
  const byCode = new Map(pool.map(m => [m.part.code, m]));
  const byId = new Map(pool.map(m => [m.part.id, m]));
  const stack: Pose[] = [];
  for (let i = seed.length - 1; i >= 0; i--) {
    const d = seed[i];
    let m = byCode.get(d.code) ?? byId.get(d.assetId);
    if (!m) {
      const part = request.parts.find(p => p.code === d.code || p.id === d.assetId);
      if (part) {
        const described = describeMaterial(part, request, request.whiteCamp ? 0 : 4);
        if (described) {
          byCode.set(part.code, described);
          byId.set(part.id, described);
          m = described;
        }
      }
    }
    if (!m) return [];
    const rad = (d.rotation * Math.PI) / 180;
    stack.push({
      m,
      x: d.x,
      y: d.y,
      sx: d.scaleX,
      sy: d.scaleY,
      deg: d.rotation,
      cos: Math.cos(rad),
      sin: Math.sin(rad)
    });
  }
  return stack;
}

/** Background repair branch: refines an existing verified layout to eliminate
 * visible leaks, semi-transparent fringes, and underlay bleed without blocking search. */
export async function repairBlackFill(
  request: FillRequest,
  seedDecorations: readonly DecorationLayer[],
  control: SearchControl = {}
): Promise<BlackFillV2Result | null> {
  const capInfo = resolveSolverLayerCap(request.options);
  if (!capInfo) return null;
  const { maxLayerCount } = request.options;
  const { cap } = capInfo;
  const { blackThreshold, positionRange } = request.options;
  let best: BlackFillV2Result | null = null;
  let champion: { stack: Pose[]; verified: Verified } | undefined;
  const { stop, report, tick } = createSolverProgressRunner(
    control,
    () => 1,
    () => best
  );
  const ownedGrids = new Set<Grid>();
  try {
    if (control.signal?.aborted) return null;
    await ensureBlackFillWasm();
    const shape = analyzeShape(request.draft, Math.min(MAX_POSITION_RANGE, positionRange));
    if (!shape || !shape.radius) return null;
    ownedGrids.add(shape.grid);
    const pool = await materials(request, tick);
    if (!pool.length) return null;
    const rimPool = await rimSpecialistMaterials(request, pool, tick);
    const seedStack = restoreSeedStack(seedDecorations, pool, request);
    if (!seedStack.length || seedStack.length > cap) return null;
    const preferred = Math.max(1, Math.min(cap, Math.round(request.options.preferredLayerCount)));
    const patchLimit = maxLayerCount !== undefined ? Math.min(cap, maxLayerCount) : Math.min(cap, preferred);
    const validate = await validator(shape, request, tick, ownedGrids);
    const initial = await validate(seedStack);
    if (!initial) return null;
    const history = control.neighborhood ? new LineHistory() : undefined;
    history?.publish(initial);
    let stalls = 0;
    const checked = async (stack: readonly Pose[]) => {
      const v = await validate(stack);
      if (!v || !history) return v;
      const before = champion!.verified;
      if (!history.allows(v) || v.result.lineLength! > before.result.lineLength! || (stack.length < champion!.stack.length && !lossless(before, v)))
        return null;
      return v;
    };
    champion = { stack: seedStack, verified: initial };
    best = initial.result;
    control.onVerified?.(initial);
    report('patch', verifiedDiagnostic(initial));
    const coarse = await refineSolverShape(request, shape, 180, tick);
    ownedGrids.add(coarse.grid);
    const g = initial.grid;
    const patchShape = await buildResampledFineShape(request, shape, g, tick);
    const fine = g.zone.length * (seedStack.length + 2) <= 5_000_000 ? patchShape : coarse;
    const acceptRepair = async (stack: Pose[], requireGain = false) => {
      if (!stack.length || stack.length > cap || stack.length > Math.max(patchLimit, champion!.stack.length)) return;
      const verified = await checked(stack);
      if (!verified) return;
      const prev = champion!.verified.result,
        r = verified.result;
      if (requireGain && r.coveredRatio <= prev.coveredRatio) return;
      if (r.coveredRatio < prev.coveredRatio || !noExtraArtifacts(prev, r) || visibleCount(r) > visibleCount(prev)) return;
      const cleaner =
        visibleCount(r) < visibleCount(prev) ||
        r.leakSamples < prev.leakSamples ||
        r.exposedSamples < prev.exposedSamples ||
        (history && r.lineLength! < prev.lineLength!);
      if (!cleaner && r.coveredRatio <= prev.coveredRatio && stack.length >= champion!.stack.length) return;
      r.referenceLayerCount = prev.referenceLayerCount;
      r.originalLayerCount = prev.originalLayerCount;
      history?.publish(verified);
      champion = { stack: stack.slice(), verified };
      best = r;
      control.onVerified?.(verified);
      report('patch', verifiedDiagnostic(verified));
    };
    const improve = async () => {
      if (maxLayerCount === undefined || history || control.repairRounds !== undefined) return;
      if (champion!.stack.length >= patchLimit || best!.coveredRatio >= request.options.targetCoverage) return;
      await spendBudget(
        patchShape,
        rimPool,
        blackThreshold,
        patchLimit,
        request.options.targetCoverage,
        tick,
        () => champion!,
        stack => acceptRepair(stack, true),
        control.onBudgetTrial
      );
    };
    await improve();
    for (let round = 0; round < (control.repairRounds ?? 2); round++) {
      const done = best.leakSamples === 0 && visibleCount(best) === 0 && best.exposedSamples === 0 && best.coveredRatio >= request.options.targetCoverage;
      if (done) break;
      const seed = round * 137;
      if (control.neighborhood) {
        const size = Math.min(neighborhoodSize(stalls), champion.stack.length);
        const startBest = best;
        const submit = async (poses: Pose[], changed: number, middle: boolean) => {
          const before = champion!.verified.result;
          await acceptRepair(poses);
          const after = champion!.verified.result;
          control.neighborhood?.onTrial?.({
            size,
            changed,
            middle,
            accepted: before !== after,
            gain: after.coveredRatio - before.coveredRatio
          });
          return before !== after;
        };
        if (control.neighborhood.guarded) {
          await guardedNeighborhood(champion.stack, patchShape, blackThreshold, tick, seed + 1531, size, submit, control.neighborhood.onScreen);
        } else {
          await rebuildNeighborhood(champion.stack, coarse, rimPool, blackThreshold, tick, seed + 1531, size, submit);
        }
        stalls = best === startBest ? stalls + 1 : 0;
      }
      await sealRimUnderlay(
        champion.stack,
        coarse,
        rimPool,
        blackThreshold,
        patchLimit,
        tick,
        () => champion!.verified.result,
        acceptRepair,
        811 + seed,
        10,
        6
      );
      await patchFit(champion.stack, patchShape, blackThreshold, tick, () => champion!.verified.result, acceptRepair, 594303 + seed, 1, 40);
      await repairJointNeighbors(champion.stack, patchShape, blackThreshold, tick, () => champion!.verified.result, acceptRepair, 713 + seed);
      if (best.leakSamples === 0 && visibleCount(best) === 0 && best.exposedSamples === 0 && best.coveredRatio >= request.options.targetCoverage) {
        const reduced = await compactLayout(champion, shape, pool, blackThreshold, tick, checked, layout => {
          history?.publish(layout.verified);
          champion = layout;
          best = layout.verified.result;
          control.onVerified?.(layout.verified);
          report('compact', verifiedDiagnostic(layout.verified));
        });
        champion = reduced;
        best = reduced.verified.result;
        break;
      }
      await contourFit(champion.stack, fine, blackThreshold, tick, acceptRepair, 1, 85, 41 + seed);
      if (champion.stack.length >= 8) {
        const rebuilt = await rebuildRim(champion.stack, coarse, pool, blackThreshold, tick, acceptRepair, round);
        await relocateStroke(rebuilt, shape, coarse, fine, pool, blackThreshold, tick, acceptRepair, seed);
      }
      const reduced = await compactLayout(champion, shape, pool, blackThreshold, tick, checked, layout => {
        history?.publish(layout.verified);
        champion = layout;
        best = layout.verified.result;
        control.onVerified?.(layout.verified);
        report('compact', verifiedDiagnostic(layout.verified));
      });
      champion = reduced;
      best = reduced.verified.result;
      await improve();
    }
  } catch (error) {
    if (error !== stop) throw error;
  } finally {
    const wasm = getBlackFillWasmSync();
    for (const grid of ownedGrids) wasm?.releaseGrid(grid);
  }
  return control.signal?.aborted ? null : best;
}

interface BeamTrial {
  shape: Shape;
  pool: Material[];
  dictionary: Pose[];
  blackThreshold: number;
  tick: Checkpoint;
  preferred: number;
}

async function runGraphTrial({
  shape,
  pool,
  dictionary,
  blackThreshold,
  tick,
  preferred,
  closing,
  pass,
  maxLayerCount,
  cap,
  prior,
  graphOnly,
  validate,
  consider,
  refine,
  ranker
}: BeamTrial & {
  closing: Pose[];
  pass: number;
  maxLayerCount?: number;
  cap: number;
  prior?: BlackFillV2Result;
  graphOnly?: boolean;
  validate: Awaited<ReturnType<typeof validator>>;
  consider: (stack: Pose[], verified: Verified) => void;
  refine: (resolution: number) => Promise<Shape>;
  ranker?: Ranker;
}) {
  const limit = maxLayerCount === undefined && prior ? Math.min(preferred, prior.decorations.length) : Math.min(cap, preferred);
  let winner: Pose[] = [],
    highest = -1;
  const inspect = async (stack: Pose[]) => {
    if (stack.length > limit) return false;
    const verified = await validate(stack);
    if (!verified) return false;
    const r = verified.result;
    if (r.coveredRatio > highest) {
      highest = r.coveredRatio;
      winner = stack;
    }
    if (prior?.referenceLayerCount && prior.referenceLayerCount > stack.length) r.referenceLayerCount = prior.referenceLayerCount;
    // A new layout may cover more of the target. Reductions still
    // require the strict pixel-wise lossless check in consider().
    if (
      graphOnly ||
      !prior ||
      (r.leakSamples <= Math.max(32, prior.leakSamples) && r.exposedSamples <= prior.exposedSamples && r.backgroundLoss <= prior.backgroundLoss)
    )
      consider(stack, verified);
    return true;
  };
  await graphSearch(shape, pool, dictionary, closing, blackThreshold, limit, pass, tick, inspect, ranker);
  if (winner.length) {
    await optimizeLayout(winner, shape, blackThreshold, tick, inspect, 3, 80);
    await contourFit(winner, shape, blackThreshold, tick, inspect, 2, 16);
    if (!graphOnly && highest >= (prior?.coveredRatio ?? 0) - 0.025) {
      const fine = await refine(224);
      await contourFit(winner, fine, blackThreshold, tick, inspect, 3, 45);
    }
  }
}

async function polishBeamResult({
  shape,
  pool,
  dictionary,
  blackThreshold,
  tick,
  preferred,
  fineShape,
  enhanced,
  budget,
  unlimited,
  assess,
  getStack
}: BeamTrial & {
  fineShape?: Shape;
  enhanced: boolean;
  budget: number;
  unlimited: boolean;
  assess: (stack: Pose[]) => Promise<boolean>;
  getStack: () => Pose[];
}) {
  // assess can replace the selected stack after each optimization.
  await optimizeLayout(getStack(), shape, blackThreshold, tick, assess);
  if (shape.contrast) {
    const revised = await redistribute(getStack(), dictionary, shape, blackThreshold, budget, tick, assess);
    await optimizeLayout(revised, shape, blackThreshold, tick, assess, 2);
  }
  if (fineShape) await optimizeLayout(getStack(), fineShape, blackThreshold, tick, assess, enhanced ? 1 : 3, 550);
  const compact =
    !unlimited && getStack().length > preferred
      ? await repack(getStack(), preferred, fineShape ?? shape, blackThreshold, tick, assess, fineShape ? 550 : 65)
      : getStack();
  if (fineShape) {
    const seamBudget = unlimited ? budget : Math.min(budget, preferred + Math.ceil(preferred * 0.16));
    await sealBackdrop(compact, fineShape, pool.slice(0, 7), blackThreshold, seamBudget, tick, assess);
  }
}

async function search(
  request: FillRequest,
  control: SearchControl,
  capture?: (stack: Pose[]) => void,
  offset = 0,
  stride = 1,
  sharedPool?: Material[]
): Promise<BlackFillV2Result | null> {
  const capInfo = resolveSolverLayerCap(request.options);
  if (!capInfo) return null;
  const { maxLayerCount, preferredLayerCount } = request.options;
  const { unlimited, cap } = capInfo;
  const variant = control.baselineV2 ? 'v3' : (control.variant ?? 'full');
  const {
    blackThreshold,
    targetCoverage,
    positionRange,
    passes = Infinity,
    gapPatchRounds,
    gapPatchSamples,
    gapPatchMaterials,
    beamWidth,
    beamCandidates,
    refineResolution
  } = request.options;
  const beamTuning = beamWidth !== undefined || beamCandidates !== undefined ? { beamWidth, beamCandidates } : undefined;
  let pass = 0;
  let best: BlackFillV2Result | null = null;
  let champion: { stack: Pose[]; verified: Verified } | undefined;
  let bestValue = -Infinity;
  let stage: Phase | undefined;
  const { stop, report, tick, addLayouts } = createSolverProgressRunner(
    control,
    () => pass,
    () => best,
    () => stage
  );
  function enter(phase: Phase) {
    stage = phase;
    report(phase);
  }
  const ownedGrids = new Set<Grid>();
  try {
    if (control.signal?.aborted) return null;
    report('analyze');
    await ensureBlackFillWasm();
    const shape = analyzeShape(request.draft, Math.min(MAX_POSITION_RANGE, positionRange));
    if (!shape || !shape.radius) return null;
    ownedGrids.add(shape.grid);
    // Private drafts change only the layer budget. Reuse the registered sprites.
    const pool = sharedPool ?? (await materials(request, tick));
    if (!pool.length) return null;
    // Each invocation (including a private draft) owns its grids across all passes.
    const refined = new Map<number, Shape>();
    const refine = async (resolution: number) => {
      const cached = refined.get(resolution);
      if (cached) return cached;
      const next = await refineSolverShape(request, shape, resolution, tick);
      ownedGrids.add(next.grid);
      refined.set(resolution, next);
      return next;
    };
    let verifiedShape: Shape | undefined;
    const fineShape = request.underlay?.length ? await refine(210) : undefined;
    let polishShape: typeof fineShape;
    const history = control.experimentalLines ? new LineHistory() : undefined;
    const validate = await validator(shape, request, tick, ownedGrids);
    shape.contrast = await backdrop(request, shape.grid, tick);
    const basePreferred = initialBlackWorkingBudget(request, shape, control);
    let preferred = unlimited ? basePreferred : Math.max(1, Math.min(cap, Math.round(preferredLayerCount)));
    const hasContrast = shape.contrast?.some(c => c > 0.01) ?? false;
    const layoutValue = (r: BlackFillV2Result) => {
      const count = r.decorations.length;
      const cost = unlimited ? 0 : Math.max(0, count - preferred) * (shape.contrast ? 0.008 : 0.002);
      const artifactPenalty = 25 * r.leakRatio + (0.02 * visibleCount(r)) / Math.max(1, shape.grid.total);
      return r.coveredRatio >= targetCoverage
        ? 2 - count / 1000 + r.coveredRatio / 1000 - artifactPenalty
        : r.coveredRatio - 170 * r.backgroundLoss - 330 * r.backgroundLoss - artifactPenalty - cost;
    };
    let lastCompacted: Verified | undefined;
    for (pass = 1; pass <= passes; pass++) {
      if (!best && pass > 6 && Number.isFinite(passes)) break;
      const dense = shape.contrast ? pass % 2 === 1 : pass % 2 === 0;
      const current = champion?.verified.result;
      const searchBudget = unlimited
        ? current && current.coveredRatio >= targetCoverage
          ? current.decorations.length
          : Math.max(basePreferred + 16 * (pass - 1), (current?.decorations.length ?? 0) + 16)
        : Math.min(cap, preferred + (dense ? Math.round(preferred / 5) : 0));
      if (unlimited) preferred = searchBudget;
      let passStack: Pose[] = [];
      let passCoverage = -Infinity;
      let finalist: { stack: Pose[]; verified: Verified } | undefined;
      let independent: BlackFillV2Result | undefined;
      // Plan a smaller independent layout before publishing a full-budget
      // solution. A published result can only be reduced by a lossless edit.
      const adaptive = !control.baselineV2 && preferred >= 8;
      const initialSize = Math.ceil(preferred * (hasContrast ? 0.85 : 0.7));
      const previewLimit = adaptive ? initialSize - 1 : preferred - 1;
      let qualityFloor: BlackFillV2Result | undefined;
      let bestFit: BlackFillV2Result | undefined;
      function consider(stack: Pose[], verified: Verified) {
        const result = verified.result;
        if (stack.length > cap) return;
        const value = layoutValue(result);
        const fewer = !!champion && stack.length < champion.stack.length;
        const cleaner =
          !!champion &&
          stack.length === champion.stack.length &&
          noExtraArtifacts(champion.verified.result, result) &&
          visibleCount(result) <= visibleCount(champion.verified.result) &&
          (visibleCount(result) < visibleCount(champion.verified.result) || result.exposedSamples < champion.verified.result.exposedSamples);
        const shorter =
          history &&
          champion &&
          stack.length === champion.stack.length &&
          result.coveredRatio >= champion.verified.result.coveredRatio &&
          noExtraArtifacts(champion.verified.result, result) &&
          history.allows(verified) &&
          result.lineLength! < champion.verified.result.lineLength!;
        const improves = shorter || cleaner || value > bestValue || (value === bestValue && result.leakRatio < (best?.leakRatio ?? 1));
        const prev = champion?.verified.result;
        const gainsCoverage = !!prev && prev.coveredRatio < targetCoverage && result.coveredRatio > prev.coveredRatio + 0.002;
        const accept =
          control.baselineV2 || !champion
            ? improves
            : fewer
              ? lossless(champion.verified, verified)
              : result.coveredRatio >= champion.verified.result.coveredRatio &&
                (gainsCoverage || (noExtraArtifacts(champion.verified.result, result) && visibleCount(result) <= visibleCount(champion.verified.result))) &&
                improves;
        if (accept && (!history || history.allows(verified))) {
          history?.publish(verified);
          if (!control.baselineV2 && fewer && champion) result.originalLayerCount = champion.verified.result.originalLayerCount;
          champion = { stack: stack.slice(), verified };
          best = result;
          bestValue = value;
          control.onVerified?.(verified);
          report('verify', verifiedDiagnostic(verified));
        }
      }
      async function assess(stack: Pose[]) {
        const pause = tick('verify', 1);
        if (pause) await pause;
        if (stack.length > cap) return false;
        const verified = await validate(stack);
        if (!verified) {
          if (!best && control.onProgress) report('occlude', diagnostic(stack, shape!.grid, blackThreshold));
          return false;
        }
        const result = verified.result;
        const quality = result.coveredRatio - 170 * result.backgroundLoss;
        if (quality > passCoverage) {
          passCoverage = quality;
          passStack = stack;
          bestFit = result;
        }
        // Compare full-budget drafts after local refinement. Publishing an
        // intermediate oversampled stack can lock in excess layers or seams.
        if (qualityFloor) {
          if (result.coveredRatio >= qualityFloor.coveredRatio && noExtraArtifacts(qualityFloor, result)) {
            if (stack.length < qualityFloor.decorations.length) result.referenceLayerCount = qualityFloor.decorations.length;
            consider(stack, verified);
          }
        } else if (!control.baselineV2 && champion && stack.length > previewLimit) {
          // Background exposure contributes to the search score, but an
          // improvement there cannot buy a loss in verified black coverage.
          if (independent && (result.coveredRatio < independent.coveredRatio || !noExtraArtifacts(independent, result))) return true;
          const prev = finalist?.verified.result;
          if (!prev || layoutValue(result) > layoutValue(prev) || (layoutValue(result) === layoutValue(prev) && result.leakSamples < prev.leakSamples))
            finalist = { stack: stack.slice(), verified };
        } else consider(stack, verified);
        return true;
      }
      report('layout');
      // Plan a terminal contraction from a large pose, including its still
      // coloured core. Try progressively longer seals if the short one leaks.
      const layoutIndex = offset + Math.floor((pass - 1) / 2) * stride + (shape.contrast ? 1 : 0);
      const root = pool[layoutIndex % 4 === 3 ? Math.floor((layoutIndex + 1) / 4) % Math.min(pool.length, 4) : 0];
      const bases = closingBases(shape, root, layoutIndex * 0.119);
      let closing: Pose[] = [];
      for (const trim of [2, 1, 0]) {
        for (const p of bases.slice(0, 6)) {
          const sequence = contract(p, shape, trim ? Math.max(0.5, root.ratio - 0.03) : root.ratio);
          const proposal = sequence.slice(0, Math.max(1, sequence.length - trim));
          if (await assess(proposal)) {
            closing = proposal;
            break;
          }
        }
        if (closing.length) break;
      }
      if (!closing.length) {
        // Materials with a disconnected body can still terminate directly
        // inside the actual pocket. Never modify either input polygon.
        for (const m of pool.slice(0, 6)) {
          const p = closingBases(shape, m, 0)[0];
          if (!p) continue;
          const seq = contract(p, shape);
          if (await assess(seq)) {
            closing = seq;
            break;
          }
          const scale = shape.radius / Math.max(1, Math.sqrt(m.colorArea));
          const small = place(m, shape.focus, scale, scale, 0);
          if (await assess([small])) {
            closing = [small];
            break;
          }
        }
      }
      if (!closing.length) continue;
      const dictionary = await layoutDictionary(shape, pool.slice(0, 5), layoutIndex, tick);
      const trial = { shape, pool, dictionary, blackThreshold, tick, preferred };
      const runGraph = (ranker?: Ranker) =>
        runGraphTrial({
          ...trial,
          closing,
          pass,
          maxLayerCount,
          cap,
          prior: champion?.verified.result,
          graphOnly: control.graphOnly,
          validate,
          consider,
          refine,
          ranker
        });
      if (control.graphOnly) {
        await runGraph(control.ranker);
        continue;
      }
      const initialStack = passStack,
        initialQuality = passCoverage;
      let seed: Pose[] = [];
      // Each size is fitted independently from the inside out. No stroke from
      // the full-budget reference is removed to manufacture a smaller result.
      const fitSize = async (limit: number) => {
        report('optimize');
        const start = seed.slice(-limit);
        passStack = start;
        passCoverage = -Infinity;
        await assess(start);
        await optimizeLayout(start, shape, blackThreshold, tick, assess, 3);
        await optimizeLayout(passStack, shape, blackThreshold, tick, assess, 3, 80);
        if (
          qualityFloor &&
          bestFit &&
          !noExtraArtifacts(qualityFloor, bestFit) &&
          passCoverage >= qualityFloor.coveredRatio - 0.02 &&
          (champion?.verified.result.coveredRatio ?? 0) < qualityFloor.coveredRatio &&
          passCoverage > (champion?.verified.result.coveredRatio ?? 0)
        ) {
          polishShape ??= fineShape ?? (await refine(220));
          await optimizeLayout(passStack, polishShape, blackThreshold, tick, assess, 2, hasContrast ? 550 : 80);
        }
      };
      if (adaptive && closing.length < initialSize) {
        await searchLayouts(shape, dictionary, closing, blackThreshold, Math.ceil(preferred * 0.95), tick, assess, pool, true, beamTuning);
        seed = passStack;
        finalist = undefined;
        passStack = initialStack;
        passCoverage = initialQuality;
      }
      // Keep the original beam intact. Long runs must not evict all of its
      // independent candidates merely because they buy more layers at once.
      for (const enhanced of control.baselineV2 ? [false] : [false, true]) {
        if (enhanced) {
          independent = finalist?.verified.result;
          passStack = [];
          passCoverage = -Infinity;
        }
        const limit = finalist?.stack.length ?? (champion && champion.verified.result.coveredRatio >= targetCoverage ? champion.stack.length : searchBudget);
        const budget = enhanced ? Math.min(searchBudget, limit) : searchBudget;
        await searchLayouts(shape, dictionary, closing, blackThreshold, budget, tick, assess, enhanced ? pool : undefined, false, beamTuning);
        if (!passStack.length) continue;
        report('optimize');
        await polishBeamResult({
          ...trial,
          fineShape,
          enhanced,
          budget,
          unlimited,
          assess,
          getStack: () => passStack
        });
      }
      if (finalist) {
        const reference = finalist;
        // Try smaller layouts first. Stop as soon as a verified one meets the
        // coverage and artifact limits of the best full-budget alternative.
        if (seed.length >= initialSize && champion) {
          qualityFloor = reference.verified.result;
          const upper = Math.min(seed.length, reference.stack.length - 1);
          let size = initialSize;
          while (size <= upper && champion.verified.result.coveredRatio < qualityFloor.coveredRatio) {
            await fitSize(size);
            if (size === upper) break;
            // A large fraction of the remaining gap needs several strokes.
            // Near the goal step one layer at a time to avoid overshooting.
            const deficit = qualityFloor.coveredRatio - passCoverage;
            const fraction = Number.isFinite(deficit) ? deficit / Math.max(0.08, 1 - passCoverage) : 1;
            const jump = Math.max(hasContrast ? 2 : 1, Math.min(Math.ceil(preferred / 10), Math.floor(fraction * preferred * 0.4)));
            size = Math.min(upper, size + jump);
          }
        }
        consider(reference.stack, reference.verified);
      }
      if (champion && preferred >= 8 && variant !== 'v3') {
        const limit = maxLayerCount === undefined ? preferred : cap;
        const inspect = async (stack: Pose[]) => {
          if (!stack.length || stack.length > limit) return;
          const verified = await validate(stack);
          if (!verified) return;
          const r = verified.result,
            old = champion!.verified.result;
          if (
            r.leakSamples > old.leakSamples ||
            r.exposedSamples > old.exposedSamples ||
            r.backgroundLoss > old.backgroundLoss ||
            r.largestLeakArea > old.largestLeakArea
          )
            return;
          if (old.referenceLayerCount && old.referenceLayerCount > stack.length) r.referenceLayerCount = old.referenceLayerCount;
          consider(stack, verified);
        };
        const original = champion.stack;
        if (variant === 'prior' || variant === 'full') await fitPrior(original, shape, blackThreshold, tick, inspect);
        if (variant !== 'prior') {
          let draft = original;
          // A denser private V3 draft explores different placements. It has
          // its own best and cannot publish a result to the live preview.
          if (maxLayerCount !== undefined && limit < 100 && pass % 2 === 1) {
            let lastDraftLayouts = 0;
            const { maxLayerCount: _, ...options } = request.options;
            await search(
              { ...request, options: { ...options, preferredLayerCount: Math.round(limit * 1.32), passes: 1 } },
              {
                variant: 'v3',
                signal: control.signal,
                stop: control.stop,
                onProgress: p => {
                  addLayouts(p.layouts - lastDraftLayouts);
                  lastDraftLayouts = p.layouts;
                  report('optimize');
                }
              },
              stack => {
                draft = stack;
              },
              pass - 1,
              1,
              pool
            );
          }
          const pause = tick('optimize');
          if (pause) await pause;
          polishShape ??= await refine(185);
          await exploreLayouts(draft, limit, shape, polishShape, blackThreshold, dictionary, tick, inspect, variant === 'full', pass);
        }
      }
      // Offline V3.1 and private over-budget drafts never enter V4.
      if (!control.variant && !control.baselineV2 && preferred >= 8) {
        // With a soft budget alternate branches across live passes. Preserve
        // any smaller fit already obtained by the independent planner.
        if (maxLayerCount !== undefined || control.disableModel || pass % 2 === 0) await runGraph();
        if (!control.disableModel && (maxLayerCount !== undefined || pass % 2 === 1)) await runGraph(trainedRanker);
      }
      // Refine the published layout without changing its layer count. Only
      // contourFit needs prefix buffers for the entire stack.
      if (champion && !control.variant && !control.baselineV2) {
        enter('contour');
        const coarse = await refine(refineResolution ?? 180);
        const g = champion.verified.grid;
        const patchShape = (verifiedShape ??= await buildResampledFineShape(request, shape, g, tick));
        const fine = g.zone.length * (champion.stack.length + 2) <= 5_000_000 ? patchShape : coarse;
        const polish = async (stack: Pose[]) => {
          if (stack.length !== champion!.stack.length || stack.length > cap) return;
          const verified = await validate(stack);
          if (!verified) return;
          const prev = champion!.verified.result;
          if (!noExtraArtifacts(prev, verified.result) || verified.result.coveredRatio < prev.coveredRatio) return;
          // A neutral edit must clean the image. Do not discard a coverage gain
          // solely for moving a dark, sub-threshold fringe during exploration.
          if (verified.result.coveredRatio === prev.coveredRatio && visibleCount(verified.result) > visibleCount(prev)) return;
          verified.result.referenceLayerCount = prev.referenceLayerCount;
          verified.result.originalLayerCount = prev.originalLayerCount;
          consider(stack, verified);
        };
        const seed = (pass - 1) * 101;
        // Give sparse layouts another independent start before spending a
        // full pass on rebuilding edges. Keep the hard-limit search order.
        const quick = maxLayerCount === undefined && pass % 2 === 1 && champion.verified.result.coveredRatio < 0.75;
        const draft = await contourFit(champion.stack, coarse, blackThreshold, tick, polish, quick ? 1 : 3, 85, 41 + seed);
        if (!quick) await contourFit(draft, fine, blackThreshold, tick, polish, 1, 85, 247 + seed);
        const rebuild = !quick && champion.verified.result.coveredRatio < targetCoverage && champion.stack.length >= 8;
        if (rebuild) {
          const gaps = rimGaps(champion.stack, coarse, blackThreshold);
          const poses: Pose[] = [];
          for (let j = 0; j < 10 && gaps.length; j++) {
            poses.push(...rimPoses(coarse, gaps, pool.slice(0, 10), 3201 + seed + j * 137, 1600));
            const pause = tick('layout', 1600);
            if (pause) await pause;
          }
          if (poses.length) {
            const aligned = await contourFit(champion.stack, coarse, blackThreshold, tick, polish, 1, 55, seed, {
              poses,
              seed
            });
            await contourFit(aligned, fine, blackThreshold, tick, polish, 1, 90, seed + 173);
          }
          const rebuilt = await rebuildRim(champion.stack, coarse, pool, blackThreshold, tick, polish, pass - 1);
          await contourFit(rebuilt, fine, blackThreshold, tick, polish, 1, 90, seed + 571);
        }
        enter('patch');
        const dirty = champion.verified.result.leakSamples > 0 || visibleCount(champion.verified.result) > 0;
        if (history?.current.length)
          await repairLines(history.current, champion.stack, patchShape, tick, async stack => {
            const prev = champion!.verified.result;
            const v = await validate(stack);
            if (
              !v ||
              v.result.coveredRatio < prev.coveredRatio ||
              !noExtraArtifacts(prev, v.result) ||
              !history.allows(v) ||
              v.result.lineLength! >= prev.lineLength!
            )
              return false;
            v.result.referenceLayerCount = prev.referenceLayerCount;
            v.result.originalLayerCount = prev.originalLayerCount;
            consider(stack, v);
            return champion!.verified === v;
          });
        await patchFit(
          champion.stack,
          patchShape,
          blackThreshold,
          tick,
          () => champion!.verified.result,
          polish,
          594303 + seed,
          !quick && dirty ? 2 : 1,
          quick ? 16 : 80
        );
        if (!quick && dirty) {
          await repairJointNeighbors(champion.stack, patchShape, blackThreshold, tick, () => champion!.verified.result, polish, 713 + seed);
        }
        if (rebuild) {
          enter('contour');
          await relocateStroke(champion.stack, shape, coarse, fine, pool, blackThreshold, tick, polish, seed);
        }
        if (champion.verified.result.coveredRatio < targetCoverage && champion.stack.length < (unlimited ? cap : Math.min(cap, preferred))) {
          enter('patch');
          const gapBudget = unlimited ? cap : Math.min(cap, preferred);
          await insertGapPatches({
            stack: champion.stack,
            shape: coarse,
            pool,
            threshold: blackThreshold,
            budget: gapBudget,
            tick,
            maxRounds: gapPatchRounds,
            samplesPerRound: gapPatchSamples,
            materialLimit: gapPatchMaterials,
            seed: 9001 + seed,
            accept: async candidate => {
              if (candidate.length > gapBudget) return false;
              const prev = champion!.verified.result;
              const v = await validate(candidate);
              if (!v || v.result.coveredRatio <= prev.coveredRatio || !noExtraArtifacts(prev, v.result)) return false;
              consider(candidate, v);
              return champion!.verified === v;
            }
          });
        }
        stage = undefined;
      }
      // Coalesce interim beam updates. Recompute only after a new champion.
      if (control.baselineV2 || !champion || lastCompacted === champion.verified) continue;
      enter('compact');
      const reduced = await compactLayout(
        champion,
        shape,
        pool,
        blackThreshold,
        tick,
        async stack => {
          const v = await validate(stack);
          return v && history && !history.allows(v) ? null : v;
        },
        layout => {
          history?.publish(layout.verified);
          champion = layout;
          best = layout.verified.result;
          control.onVerified?.(layout.verified);
          bestValue = layoutValue(best);
          report('optimize', verifiedDiagnostic(layout.verified));
        }
      );
      lastCompacted = reduced.verified;
      stage = undefined;
    }
  } catch (error) {
    if (error !== stop) throw error;
  } finally {
    const wasm = getBlackFillWasmSync();
    for (const grid of ownedGrids) wasm?.releaseGrid(grid);
  }
  if (champion) capture?.(champion.stack);
  return control.signal?.aborted ? null : best;
}
