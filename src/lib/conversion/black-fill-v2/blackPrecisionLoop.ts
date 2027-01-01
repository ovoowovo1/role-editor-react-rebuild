import { buildFineOptShape, runCleanResynthesis, runShrinkOptimizeHeal } from './cleanRebuild';
import { improves, type Checked, type createVerifier } from './precision';
import type { FillRequest, Material, Pose, Shape } from './types';

type Verifier = ReturnType<typeof createVerifier>;

export interface BlackCompactRebuildState {
  lnsRound: number;
  lnsConsecutiveFails: number;
  cleanRebuildRound: number;
  getFineShape(): Promise<Shape>;
}

export function createBlackCompactRebuildState(request: FillRequest, shape: Shape): BlackCompactRebuildState {
  let fineShapePromise: Promise<Shape> | null = null;
  return {
    lnsRound: 0,
    lnsConsecutiveFails: 0,
    cleanRebuildRound: 0,
    getFineShape() {
      if (!fineShapePromise) fineShapePromise = buildFineOptShape(request, shape, 128);
      return fineShapePromise;
    }
  };
}

export async function runBlackCompactRebuildStep(params: {
  state: BlackCompactRebuildState;
  best: Checked;
  shape: Shape;
  pool: Material[];
  verifier: Verifier;
  threshold: number;
  minScale: number;
  maxLeakRatio: number;
  compactMaxDropRatio: number;
  compactFloor: { cells?: number; ratio?: number };
  shouldAbort: () => boolean;
}): Promise<Checked | null> {
  const {
    state,
    best,
    shape,
    pool,
    verifier,
    threshold,
    minScale,
    maxLeakRatio,
    compactMaxDropRatio,
    compactFloor,
    shouldAbort
  } = params;
  const fineShape = await state.getFineShape();
  const useClean = state.lnsConsecutiveFails >= 6 && best.stack.length > 60;
  const improved = useClean
    ? await runCleanResynthesis({
        best,
        fineShape,
        shape,
        pool,
        verifier,
        white: false,
        threshold,
        minScale,
        maxLeakRatio,
        compactFloor,
        round: state.cleanRebuildRound++,
        shouldAbort
      })
    : await runShrinkOptimizeHeal({
        best,
        fineShape,
        shape,
        pool,
        verifier,
        white: false,
        threshold,
        minScale,
        maxLeakRatio,
        compactMaxDropRatio,
        compactFloor,
        round: state.lnsRound++,
        rankRedundancy: verifier.rankRedundancy,
        shouldAbort
      });
  if (useClean) state.lnsConsecutiveFails = 0;
  if (improved && !shouldAbort()) {
    improved.result.originalLayerCount = best.result.originalLayerCount;
    state.lnsConsecutiveFails = 0;
    return improved;
  }
  if (!useClean) state.lnsConsecutiveFails++;
  return null;
}

/**
 * Post-batch free-rider strip: remove newly-prepended layers that contribute
 * virtually zero unique black coverage (and zero sole mask) before committing `best`.
 */
export async function stripBlackFreeRiders(
  accepted: Checked,
  prior: Checked,
  verifier: Verifier,
  targetCoverage: number,
  maxLeakRatio: number,
  minLayerGainCells: number
): Promise<Checked> {
  if (minLayerGainCells <= 0 || accepted.stack.length - prior.stack.length < 2) {
    return accepted;
  }
  const added = accepted.stack.length - prior.stack.length;
  const prepended =
    accepted.stack.length >= added && prior.stack.every((p, i) => accepted.stack[added + i] === p);
  if (!prepended) return accepted;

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
  const tryStrip = async (dropSet: Set<number>): Promise<Checked | null> => {
    if (!dropSet.size || dropSet.size >= added) return null;
    const trimmed: Pose[] = accepted.stack.filter((_, idx) => !dropSet.has(idx));
    const recheck = await verifier.check(trimmed, prior, false);
    if (
      typeof recheck !== 'string' &&
      improves(recheck.result, prior.result, targetCoverage, false, maxLeakRatio, minLayerGainCells)
    ) {
      return recheck;
    }
    return null;
  };
  const stripped =
    (await tryStrip(dropLow)) ?? (dropZero.size < dropLow.size ? await tryStrip(dropZero) : null);
  return stripped ?? accepted;
}
