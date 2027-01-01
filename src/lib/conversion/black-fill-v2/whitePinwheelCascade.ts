import { composite, footprint } from './compositor';
import { LEAK_BRIGHTNESS_PAD, LEAK_MIN_ALPHA } from './pixelClassification';
import { evalBlockUnderCurWasm } from './wasmKernel';
import { buildSinkBlock, mergePocketTrunks, outsideInBlock } from './whiteBlockBuilders';
import { resolveMaxOutsideCyan, type WhiteMaterialSpec } from './whiteFillPocket';
import type { PinwheelVerifyResult } from './whitePinwheelTypes';

export type { PinwheelVerifyResult };

import type { Grid, Material, Pose, Shape } from './types';
import { buildSinkMask, findGapSinkTargets, findPerPocketSinkRects, findSinkRects, type SinkRect, splitConnectedMask } from './whiteSinkMask';

export interface PinwheelOptions {
  seedPerPocket?: boolean;
  /** Restrict growth to one pocket, without changing the verification grid. */
  pocketMask?: Uint8Array;
  outsideIn?: boolean;
  angles: number[];
  gap: number;
  blockLims: number[];
  maxRounds: number;
  leakWeight: number;
  lookaheadRounds?: number;
  /** Soft wall-clock deadline (performance.now() ms) to keep passes responsive. */
  deadlineMs?: number;
  /** Optional fine-grid check called only when a candidate beats the current round best. */
  gpuFine?: { grid: Grid; minScale: number; leakCap: number };
  verifyFine?: (stack: readonly Pose[]) => boolean;
  /** Enable gap-cluster targeting and dynamic lateral steering for pointed corners. */
  targetGaps?: boolean;
  /** Override the marginal coverage ranking exponent for established sinks. */
  layerExponent?: number;
  /** Threshold & cyan mode for ultra-fast associative `cur OVER blk` coarse pre-screening. */
  threshold?: number;
  concentrateCyan?: boolean | number;
  onEval?: () => void;
  maxCandidateLeakRatio?: number;
  /** Retain ranked alternatives for a single independent exact retry. */
  onRankedCandidates?: (candidates: readonly { st: Pose[]; score: number }[]) => void;
  /** Optional round callback for live incremental progress publishing. */
  onRound?: (stack: Pose[], evalResult: PinwheelVerifyResult, round: number) => void;
  abortCheck?: () => boolean;
}

/**
 * Ultra-fast associative coarse evaluator for `blk.concat(cur)` = `cur OVER blk`.
 * Skips every pixel where `cur` is already opaque (`opaqueAbove === 1`) and composites ONLY
 * the ~15–40 new layers in `blk` instead of re-compositing all 200+ layers of `cur`.
 */
function evalBlockUnderCur(
  blk: readonly Pose[],
  grid: Grid,
  curRgba: Uint8Array,
  opaqueAbove: Float32Array,
  blkRgba: Uint8Array,
  outMask: Uint8Array | null,
  threshold: number,
  concentrateCyan: boolean | number
): { coveredRatio: number; leakRatio: number } | null {
  const maxOutsideCyan = resolveMaxOutsideCyan(threshold, concentrateCyan);
  const wasmRes = evalBlockUnderCurWasm(blk, grid, curRgba, opaqueAbove, outMask, threshold, maxOutsideCyan);
  if (wasmRes !== undefined) return wasmRes;
  const n = grid.zone.length;
  blkRgba.fill(0);
  for (let p = 0; p < blk.length; p++) {
    footprint(
      blk[p],
      grid,
      (i, src) => {
        const off = i * 4;
        const a = src[3] / 255;
        const behind = (blkRgba[off + 3] / 255) * (1 - a);
        const alpha = a + behind;
        if (alpha > 0) {
          blkRgba[off] = Math.round((src[0] * a + blkRgba[off] * behind) / alpha);
          blkRgba[off + 1] = Math.round((src[1] * a + blkRgba[off + 1] * behind) / alpha);
          blkRgba[off + 2] = Math.round((src[2] * a + blkRgba[off + 2] * behind) / alpha);
          blkRgba[off + 3] = Math.round(255 * alpha);
        }
      },
      undefined,
      opaqueAbove
    );
  }

  const whiteChroma = Math.max(8, threshold);
  const leakChroma = whiteChroma + 4;
  const zone = grid.zone;
  let covered = 0;
  let leakSamples = 0;

  for (let i = 0; i < n; i++) {
    const z = zone[i];
    const j = i * 4;
    const caByte = curRgba[j + 3];
    let r: number;
    let g: number;
    let b: number;
    let a: number;

    if (caByte === 255) {
      r = curRgba[j];
      g = curRgba[j + 1];
      b = curRgba[j + 2];
      a = 255;
    } else {
      const baByte = blkRgba[j + 3];
      if (baByte === 0) {
        r = curRgba[j];
        g = curRgba[j + 1];
        b = curRgba[j + 2];
        a = caByte;
      } else if (caByte === 0) {
        r = blkRgba[j];
        g = blkRgba[j + 1];
        b = blkRgba[j + 2];
        a = baByte;
      } else {
        const ca = caByte / 255;
        const behind = (baByte / 255) * (1 - ca);
        const alpha = ca + behind;
        r = Math.round((curRgba[j] * ca + blkRgba[j] * behind) / alpha);
        g = Math.round((curRgba[j + 1] * ca + blkRgba[j + 1] * behind) / alpha);
        b = Math.round((curRgba[j + 2] * ca + blkRgba[j + 2] * behind) / alpha);
        a = Math.round(255 * alpha);
      }
    }

    if (z === 0) {
      if (a >= 8) return null;
      if (outMask) outMask[i] = 0;
      continue;
    }
    if (z === 2) {
      if (outMask) outMask[i] = 0;
      continue;
    }

    if (maxOutsideCyan > 0) {
      const cyan = Math.min(g, b) - r;
      if (cyan * a > maxOutsideCyan * 255) return null;
    }

    const hi = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
    const lo = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
    const invHi = 255 - lo;
    const chroma = hi - lo;

    const isWhite = a >= 245 && invHi <= threshold && chroma <= whiteChroma;
    if (isWhite) covered += 1;
    if (a >= LEAK_MIN_ALPHA && (invHi > threshold + LEAK_BRIGHTNESS_PAD || chroma > leakChroma)) {
      leakSamples += 1;
    }
    if (outMask) {
      outMask[i] = (isWhite ? 1 : 0) | (a < 245 ? 2 : 0);
    }
  }

  if (covered === 0) return null;
  return { coveredRatio: covered / grid.total, leakRatio: leakSamples / grid.total };
}

/**
 * Multi-round Pinwheel Safe-Sink Cascade:
 * Prepends straight zero-tilt blocks underneath `initialStack` so every block's trailing
 * non-white body lands cleanly inside the existing solid white area or the orange dump zone.
 */
type CascadeResult = { stack: Pose[]; eval: PinwheelVerifyResult; history: Pose[][] } | null;
type SeedBatch = { grid: Grid; material: Material; cyan: number; threshold: number } & ({ current: Uint8Array; blocks: Pose[][] } | { stack: Pose[] });

type CascadeArgs = [
  Pose[],
  PinwheelVerifyResult | null,
  Shape,
  Material,
  WhiteMaterialSpec,
  number,
  (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  PinwheelOptions
];
export function runPinwheelCascade(...args: CascadeArgs): CascadeResult {
  const result = pinwheelRounds(...args).next();
  if (!result.done) throw Error('Unexpected asynchronous seed');
  return result.value;
}

export async function runThirdSeed(backend: import('./thirdGpu').ThirdBackend | undefined, ...args: CascadeArgs): Promise<CascadeResult> {
  if (!backend?.available) return runPinwheelCascade(...args);
  const rounds = pinwheelRounds(...args, true);
  let next = rounds.next();
  while (!next.done) {
    const batch = next.value;
    const { grid, material, cyan, threshold } = batch;
    const scores = await backend.dispatch(d =>
      'stack' in batch ? d.fine(grid, material, batch.stack, cyan, threshold) : d.seed(grid, material, batch.current, batch.blocks, cyan, threshold)
    );
    next = rounds.next(scores);
  }
  return next.value;
}

function* pinwheelRounds(
  initialStack: Pose[],
  initialEval: PinwheelVerifyResult | null,
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  opts: PinwheelOptions,
  parallel = false
): Generator<SeedBatch, CascadeResult, Uint32Array | null> {
  let cur = initialStack;
  let curV = initialEval;
  const history: Pose[][] = [];
  const g = shape.grid;
  const lookahead = opts.lookaheadRounds ?? 4;

  const flips: ReadonlyArray<1 | -1> = spec.third ? [1, -1] : [1];
  const useFastAssoc = opts.threshold !== undefined;
  const nGrid = g.zone.length;
  const curRgba = useFastAssoc ? new Uint8Array(nGrid * 4) : null;
  const blkRgba = useFastAssoc ? new Uint8Array(nGrid * 4) : null;
  const opaqueAbove = useFastAssoc ? new Float32Array(nGrid) : null;
  const fastMask = useFastAssoc ? new Uint8Array(nGrid) : null;

  const shouldStop = () => Boolean(opts.abortCheck?.() || (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs));
  for (let round = 0; round < opts.maxRounds && cur.length < cap - 2; round++) {
    if (shouldStop()) break;
    const sink = buildSinkMask(g, curV?.mask ?? null);
    if (opts.pocketMask) {
      for (let i = 0; i < sink.length; i++) {
        if (g.zone[i] === 2 && !opts.pocketMask[i]) sink[i] = 0;
      }
    }
    const components = !curV && round === 0 && opts.seedPerPocket !== false ? splitConnectedMask(g, sink) : [];
    const remB = cap - cur.length;
    const pad = round === 0 && !curV ? (spec.contour ? 0.18 : 0.35) : g.step * 0.7;
    const layerExp = opts.layerExponent ?? (remB <= 45 ? 0.38 : 0.72);

    if (useFastAssoc && curRgba && opaqueAbove) {
      curRgba.fill(0);
      if (cur.length) composite(cur, g, curRgba);
      for (let i = 0; i < nGrid; i++) {
        opaqueAbove[i] = curRgba[i * 4 + 3] === 255 ? 1 : 0;
      }
    }

    const lims = opts.blockLims.map(l => Math.min(remB, l)).filter((l, idx, arr) => l >= 1 && arr.indexOf(l) === idx);

    // Pre-screen all candidates with fast associative `cur OVER blk`, then exact-verify only top candidates.
    const topCands: Array<{ st: Pose[]; v: PinwheelVerifyResult | null; score: number }> = [];
    const maxTop = opts.verifyFine ? 8 : useFastAssoc ? 5 : 1;

    const blocks: Pose[][] = [];
    const angles: number[] = [];
    const tryCandidate = (ang: number, rect: SinkRect, lim: number, flip: 1 | -1, steer: boolean, cached?: Pose[]) => {
      const blk =
        cached ??
        (opts.outsideIn
          ? outsideInBlock(shape, m, spec, ang, rect, opts.gap, lim, flip, pad)
          : buildSinkBlock(shape, m, spec, ang, rect, opts.gap, lim, flip, pad, steer));
      if (!blk.length) return;
      if (blk.length + cur.length > cap) return;
      if (parallel && curRgba) {
        blocks.push(blk);
        angles.push(ang);
      } else evaluate(ang, blk);
    };

    const evaluate = (ang: number, blk: Pose[], gpu?: { coveredRatio: number; leakRatio: number }) => {
      let mv: PinwheelVerifyResult | null = null;
      let cov: number;
      let leak: number;
      let evalMask: Uint8Array | null = null;

      if (useFastAssoc && curRgba && opaqueAbove && blkRgba) {
        opts.onEval?.();
        const wantMask = round < lookahead ? fastMask : null;
        const fast = gpu ?? evalBlockUnderCur(blk, g, curRgba, opaqueAbove, blkRgba, wantMask, opts.threshold!, opts.concentrateCyan ?? false);
        if (!fast) return;
        cov = fast.coveredRatio;
        leak = fast.leakRatio;
        evalMask = wantMask;
      } else {
        mv = verifyCoarse(blk.concat(cur));
        if (!mv) return;
        cov = mv.coveredRatio;
        leak = mv.leakRatio;
        evalMask = mv.mask;
      }

      if (opts.maxCandidateLeakRatio !== undefined && leak > opts.maxCandidateLeakRatio) return;
      const gain = cov - (curV?.coveredRatio ?? 0);
      if (gain <= 0.0015) return;
      const leakInc = Math.max(0, leak - (curV?.leakRatio ?? 0));
      let score = gain / Math.max(4, blk.length) ** layerExp - opts.leakWeight * leakInc;
      const bestSoFar = topCands.length ? topCands[0].score : -Infinity;
      if (evalMask && round < lookahead && gain > 0.008 && score > bestSoFar * 0.7) {
        const nextSink = buildSinkMask(g, evalMask);
        const nextRect = findSinkRects(g, nextSink, null, ang + Math.PI / 2)[0];
        if (nextRect) {
          score += 0.25 * (nextRect.area / Math.max(1, shape.extent * shape.extent));
        }
      }
      if (topCands.length < maxTop || score > topCands[topCands.length - 1].score) {
        const merged = blk.concat(cur);
        let pos = topCands.length;
        while (pos > 0 && score > topCands[pos - 1].score) pos--;
        topCands.splice(pos, 0, { st: merged, v: mv, score });
        if (topCands.length > maxTop) topCands.length = maxTop;
      }
    };

    for (let ai = 0; ai < opts.angles.length; ai++) {
      if (shouldStop()) break;
      const ang = opts.angles[ai];
      const rects = findPerPocketSinkRects(g, sink, curV?.cells ?? null, ang, components);
      for (let ri = 0; ri < rects.length; ri++) {
        if (shouldStop()) break;
        const rect = rects[ri];
        // A sink-first run is independent of the budget until truncated.
        // It is stored in paint order, so shorter runs are suffixes.
        const longest =
          !opts.outsideIn && lims.length > 1 ? flips.map(f => buildSinkBlock(shape, m, spec, ang, rect, opts.gap, Math.max(...lims), f, pad)) : undefined;
        for (let li = 0; li < lims.length; li++) {
          const lim = lims[li];
          for (let fi = 0; fi < flips.length; fi++) {
            const full = longest?.[fi];
            if (full && li && full.length <= lims[li - 1] && lim >= full.length) continue;
            tryCandidate(ang, rect, lim, flips[fi], false, full?.slice(-lim));
          }
        }
      }
    }

    // Gap-cluster-targeted steered shingles directly aim into uncovered lobes & sharp corners
    // once a base white sink exists (or during dedicated patch rounds).
    if ((opts.targetGaps || round >= 3) && curV && !shouldStop()) {
      const gapTargets = findGapSinkTargets(g, sink, curV.cells, 4);
      const gapLim = lims[lims.length - 1];
      for (let gi = 0; gi < Math.min(10, gapTargets.length); gi++) {
        if (shouldStop()) break;
        const gt = gapTargets[gi];
        for (const flip of flips) {
          if (!opts.outsideIn) tryCandidate(gt.angle, gt.rect, gapLim, flip, true);
          tryCandidate(gt.angle, gt.rect, gapLim, flip, false);
        }
      }
    }

    if (blocks.length && curRgba) {
      const scores = yield {
        grid: g,
        material: m,
        current: curRgba,
        blocks,
        threshold: opts.threshold!,
        cyan: resolveMaxOutsideCyan(opts.threshold!, opts.concentrateCyan ?? false)
      };
      blocks.forEach((block, i) => {
        if (!scores) evaluate(angles[i], block);
        else if (!scores[3 * i] && scores[3 * i + 1])
          evaluate(angles[i], block, {
            coveredRatio: scores[3 * i + 1] / g.total,
            leakRatio: scores[3 * i + 2] / g.total
          });
      });
    }
    opts.onRankedCandidates?.(topCands);
    let bestAdd: { st: Pose[]; v: PinwheelVerifyResult; score: number } | null = null;
    for (let ci = 0; ci < topCands.length; ci++) {
      if (shouldStop()) break;
      const cand = topCands[ci];
      const exactCoarse = cand.v ?? verifyCoarse(cand.st);
      if (!exactCoarse) continue;
      if (exactCoarse.coveredRatio - (curV?.coveredRatio ?? 0) <= 0.001) continue;
      const screen = opts.gpuFine;
      let valid: boolean | undefined;
      if (parallel && screen && cand.st.length <= 2048) {
        if (cand.st.some(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) < screen.minScale)) continue;
        const scores = yield {
          grid: screen.grid,
          material: m,
          stack: cand.st,
          threshold: opts.threshold!,
          cyan: resolveMaxOutsideCyan(opts.threshold!, opts.concentrateCyan ?? false)
        };
        if (scores) valid = !scores[0] && scores[1] > 0 && scores[2] <= screen.grid.total * screen.leakCap;
      }
      if (valid ?? (!opts.verifyFine || opts.verifyFine(cand.st))) {
        bestAdd = { st: cand.st, v: exactCoarse, score: cand.score };
        break;
      }
    }

    if (!bestAdd) break;
    cur = bestAdd.st;
    curV = bestAdd.v;
    history.push(cur);
    opts.onRound?.(cur, curV, round);
  }

  return curV ? { stack: cur, eval: curV, history } : null;
}

// Let each disconnected pocket grow its own white area before the global
// greedy search. Only the candidate generator sees the restricted mask.
export function growPocketBranches(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  opts: PinwheelOptions
) {
  const grid = shape.grid;
  const components = splitConnectedMask(grid, buildSinkMask(grid, null));
  if (components.length < 2 || !opts.verifyFine) return null;
  const budget = Math.min(32, Math.floor(cap / (2 * components.length)));
  if (budget < 8) return null;
  const trunks: Pose[][] = [];
  const pocketMask = new Uint8Array(grid.zone.length);
  for (const indices of components) {
    if (opts.abortCheck?.() || (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs)) return null;
    for (const i of indices) pocketMask[i] = 1;
    const branch = runPinwheelCascade([], null, shape, m, spec, budget, verifyCoarse, {
      ...opts,
      pocketMask,
      seedPerPocket: false,
      maxRounds: 2,
      onRound: undefined
    });
    for (const i of indices) pocketMask[i] = 0;
    if (branch) trunks.push(branch.stack);
  }
  return mergePocketTrunks(trunks, verifyCoarse, opts.verifyFine);
}
