import { pocketExtensions, stretchWhiteRun, repairWhiteBudget, type WhiteTrial } from './whiteBudget';
import { composite, contained, layer, place } from './compositor';
import { describe as describeMaterial } from './materialGeometry';
import { lossless, type Verified } from './qualityValidator';
import { analyzeShape, makeGrid } from './shapeAnalysis';
import { ensureBlackFillWasm } from './wasmKernel';
import { resolveEffectiveMinScale } from './reachability';
import {
  buildBaseSweep,
  buildContourVortex,
  buildMultiBandSweep,
  buildPocketSeedTrunk,
  buildMultiPocketSeedTrunks,
  growPocketBranches,
  buildRimSweep,
  buildRingsBase,
  resolveMaxOutsideCyan,
  shouldUseTightThirdSeed,
  whitePolygonMean,
  isNearCentralWhitePocket,
  hasNarrowWhitePocket,
  runPinwheelCascade,
  runThirdSeed,
  spiralTrial,
  royalSpiral,
  measureWhiteContour,
  slideWhiteEdge,
  whiteSpec,
  type PinwheelVerifyResult,
} from './whiteFillGeometry';
import type { SearchControl } from './solver';
import { WHITE_WORKING_BUDGET, WHITE_WORKING_BUDGET_STEP, type BlackFillV2Result, type FillRequest, type Grid, type Pose, type Shape } from './types';

// Weak antialiasing outside the dump zone is still measured and shown as residual colour.
const LEAK_MIN_ALPHA = 24;
const LEAK_BRIGHTNESS_PAD = 8;

const WHITE_BIT = 1;
const EXPOSED_BIT = 2;
const LEAK_BIT = 4;

// Measure long, thin seams separately from total residual area.
export function longestSeam(cells: Uint8Array, width: number, step: number) {
  const vertical = new Uint32Array(width);
  let longest = 0;
  let horizontal = 0;
  for (let i = 0; i < cells.length; i++) {
    const col = i % width;
    if (cells[i] === 4) {
      horizontal = col ? horizontal + 1 : 1;
      vertical[col] += 1;
      if (horizontal > longest) longest = horizontal;
      if (vertical[col] > longest) longest = vertical[col];
    } else {
      horizontal = 0;
      vertical[col] = 0;
    }
  }
  return longest * step;
}

export interface WhiteVerification {
  best: Omit<BlackFillV2Result, 'decorations'>;
  mask: Uint8Array;
  diagnostic: { width: number; height: number; cells: Uint8Array };
}

/**
 * Pure TypeScript reference implementation of white-fill verification.
 * Bit-identical to Rust WASM `bf_validate_white` for parity testing and fallback.
 */
export function verifyWhiteTs(
  stack: readonly Pose[],
  grid: Grid,
  threshold: number,
  concentrateCyan: boolean | number,
): WhiteVerification | null {
  const n = grid.zone.length;
  const pixels = new Uint8Array(n * 4);
  composite(stack, grid, pixels);

  const whiteChroma = Math.max(8, threshold);
  const leakChroma = whiteChroma + 4;
  const maxOutsideCyan = resolveMaxOutsideCyan(threshold, concentrateCyan);
  const patches = new Uint8Array(n);
  const mask = new Uint8Array(n);
  const cells = new Uint8Array(n);
  const zone = grid.zone;

  let covered = 0;
  let leakSamples = 0;
  let exposedSamples = 0;
  let largestLeakArea = 0;

  for (let i = 0; i < n; i++) {
    const j = i * 4;
    const a = pixels[j + 3];
    const z = zone[i];
    if (z === 0) {
      if (a >= 8) return null;
      continue;
    }
    if (z === 2) {
      cells[i] = 3;
      continue;
    }

    const r = pixels[j];
    const g = pixels[j + 1];
    const b = pixels[j + 2];

    if (maxOutsideCyan > 0) {
      const cyan = Math.min(g, b) - r;
      if (cyan * a > maxOutsideCyan * 255) return null;
    }

    const hi = Math.max(r, g, b);
    const lo = Math.min(r, g, b);
    const invHi = 255 - lo;
    const chroma = hi - lo;

    const isWhite = a >= 245 && invHi <= threshold && chroma <= whiteChroma;
    const isLeak = a >= LEAK_MIN_ALPHA && (invHi > threshold + LEAK_BRIGHTNESS_PAD || chroma > leakChroma);

    let m = 0;
    if (isWhite) {
      covered += 1;
      m |= WHITE_BIT;
    }
    if (isLeak) {
      patches[i] = 1;
      leakSamples += 1;
      m |= LEAK_BIT;
    }
    if (a < 245) {
      exposedSamples += 1;
      m |= EXPOSED_BIT;
    }
    mask[i] = m;
    cells[i] = isLeak ? 4 : isWhite ? 2 : 1;
  }

  if (covered === 0) return null;

  if (leakSamples > 0) {
    const w = grid.width;
    const h = grid.height;
    const queue: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!patches[i]) continue;
      queue.length = 0;
      queue.push(i);
      patches[i] = 0;
      let k = 0;
      while (k < queue.length) {
        const idx = queue[k++];
        const y = Math.floor(idx / w);
        const x = idx - y * w;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          const row = ny * w;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const p = row + nx;
            if (patches[p]) {
              patches[p] = 0;
              queue.push(p);
            }
          }
        }
      }
      const area = queue.length * grid.step * grid.step;
      if (area > largestLeakArea) largestLeakArea = area;
    }
  }

  const lineLength = longestSeam(cells, grid.width, grid.step);
  return {
    best: {
      coveredRatio: covered / grid.total,
      leakRatio: leakSamples / grid.total,
      leakSamples,
      spillSamples: 0,
      largestLeakArea,
      lineLength,
      white: true,
      originalLayerCount: stack.length,
      exposedSamples,
      backgroundLoss: 0,
    },
    mask,
    diagnostic: { width: grid.width, height: grid.height, cells },
  };
}

function verify(
  stack: readonly Pose[],
  grid: Grid,
  threshold: number,
  wasm: Awaited<ReturnType<typeof ensureBlackFillWasm>>,
  concentrateCyan: boolean | number,
): WhiteVerification | null {
  if (!stack.length) return null;
  if (wasm) {
    const mask = new Uint8Array(grid.zone.length);
    const cells = new Uint8Array(grid.zone.length);
    const metrics = wasm.validateWhiteStack(stack, grid, threshold, concentrateCyan, mask, cells);
    if (!metrics) return null;
    return {
      best: {
        coveredRatio: metrics.coveredRatio,
        leakRatio: metrics.leakRatio,
        leakSamples: metrics.leakSamples,
        spillSamples: metrics.spillSamples,
        largestLeakArea: metrics.largestLeakArea,
        lineLength: metrics.lineLength,
        white: true,
        originalLayerCount: stack.length,
        exposedSamples: metrics.exposedSamples,
        backgroundLoss: 0,
      },
      mask,
      diagnostic: { width: grid.width, height: grid.height, cells },
    };
  }
  return verifyWhiteTs(stack, grid, threshold, concentrateCyan);
}

export function whiteScore(
  b: Pick<BlackFillV2Result, 'coveredRatio' | 'leakRatio' | 'lineLength' | 'originalLayerCount'>,
  extent: number,
  cap: number,
  penalizeColor: boolean,
  isThird = true,
) {
  const denom = Math.max(1e-6, b.coveredRatio + b.leakRatio);
  const purity = b.coveredRatio / denom;
  const seamNorm = (b.lineLength ?? 0) / Math.max(1, extent);
  const layerNorm = b.originalLayerCount / Math.max(1, cap);
  if (!penalizeColor) {
    return (
      b.coveredRatio * (0.85 + 0.15 * purity) -
      0.28 * b.leakRatio -
      0.03 * seamNorm -
      0.01 * layerNorm
    );
  }
  const leakW = isThird ? 1.8 : 2.25;
  const seamW = isThird ? 0.12 : 0.05;
  return (
    b.coveredRatio * (0.6 + 0.4 * purity * purity) -
    leakW * b.leakRatio -
    seamW * seamNorm -
    0.01 * layerNorm
  );
}

type WhiteCandidateMetrics = Pick<BlackFillV2Result, 'coveredRatio' | 'leakSamples' | 'largestLeakArea' | 'spillSamples'>;
interface WhiteReplacementContext {
  forceFewer: boolean;
  third: boolean;
  live: boolean;
  phase: 'verify' | 'patch' | 'compact';
  singlePocket: boolean;
  previousCount: number;
  nextCount: number;
  previousScore: number;
  score: number;
}

/** Distinguish independent finite Royal layouts from edits to an incumbent. */
export function classifyWhiteReplacement(
  old: WhiteCandidateMetrics | undefined, next: WhiteCandidateMetrics, context: WhiteReplacementContext
) {
  const gain = !!old && next.coveredRatio > old.coveredRatio &&
    next.leakSamples <= old.leakSamples && next.largestLeakArea <= old.largestLeakArea && !next.spillSamples;
  // A timed intermediate preview must not lock out a cleaner, higher
  // coverage independent layout. Keep the live search schedule unchanged.
  const independentPareto = !context.live && !context.third && context.phase === 'verify' &&
    gain && context.score > context.previousScore;
  const fewer = context.forceFewer || (!!old && context.nextCount < context.previousCount &&
    (context.singlePocket || context.score <= context.previousScore) && !independentPareto);
  return { gain, fewer };
}

function coarseWhiteScore(
  ev: Pick<PinwheelVerifyResult, 'coveredRatio' | 'leakRatio'>,
  penalizeColor: boolean,
  isThird: boolean,
) {
  const denom = Math.max(1e-6, ev.coveredRatio + ev.leakRatio);
  const purity = ev.coveredRatio / denom;
  if (!penalizeColor) {
    return ev.coveredRatio * (0.85 + 0.15 * purity) - 0.28 * ev.leakRatio;
  }
  const leakW = isThird ? 1.8 : 2.25;
  return ev.coveredRatio * (0.6 + 0.4 * purity * purity) - leakW * ev.leakRatio;
}

function angleRing(base: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(base + (i * Math.PI * 2) / count);
  return out;
}

export { hasNarrowWhitePocket } from './whiteFillGeometry';

export function shouldTryRoyalCentralSeed(shape: Pick<Shape, 'dump' | 'radius'>, cap: number, centered: boolean) {
  return centered && cap >= 300 && !hasNarrowWhitePocket(shape);
}

export async function solveWhiteFill(request: FillRequest, control: SearchControl & {strategy?: 'A' | 'B' | 'C'; onWhiteRepair?:(kind:WhiteTrial)=>void; gpuSeed?: import('./thirdGpu').ThirdBackend}) {
  const start = performance.now();
  const third = request.whiteCamp === 'third';
  if (!third && request.whiteCamp !== 'royal') return null;
  const part = request.parts.find((p) => p.code === (third ? 'third_deco_45' : 'royal_deco_47'));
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
  const buildCleanCore = third && (unlimited || (request.options.maxLayerCount ?? request.options.preferredLayerCount) >= 900) &&
    request.mode === 'search' && offset === 0 &&
    shouldUseTightThirdSeed(shape, 4, concentrateCyan) && isNearCentralWhitePocket(shape) &&
    hasNarrowWhitePocket(shape, 1.5);
  const threshold = buildCleanCore ? Math.min(4, request.options.blackThreshold) : request.options.blackThreshold;
  const spec = whiteSpec(third, threshold);
  const grid = makeGrid(shape.polygon, shape.dumps ?? shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const wasm = await ensureBlackFillWasm();
  // Construction routines need a finite working capacity even in an unlimited session.
  let cap = unlimited ? WHITE_WORKING_BUDGET : Math.floor(request.options.maxLayerCount ?? request.options.preferredLayerCount);
  if (!Number.isSafeInteger(cap) || cap < 1) return null;

  const passes = request.options.passes ?? (request.mode === 'search' ? Infinity : 1);
  // An unlimited angular Third pocket benefits from the same construction
  // room as high-cap finite search. No finite layer limit is changed.
  if (unlimited && third && shouldUseTightThirdSeed(shape, threshold, concentrateCyan) &&
      isNearCentralWhitePocket(shape) && hasNarrowWhitePocket(shape, 1.5)) cap = Math.max(cap, 900);
  const contour = concentrateCyan ? measureWhiteContour(material, threshold) : undefined;
  // Start with strict tolerance-linked cyan limit (36 at threshold=16); relax ONLY if extreme tiny dump finds 0 solutions.
  let activeCyanMode: number = concentrateCyan ? 1 : 0;
  const fallbackCyanCap = Math.max(64, Math.round(threshold * 4));
  const penalizeColor = third ? concentrateCyan : true;
  const stride = Math.max(1, control.stride ?? request.searchStride ?? 1);

  const coarseMask = new Uint8Array(shape.grid.zone.length);
  const coarseCells = new Uint8Array(shape.grid.zone.length);
  const fineMaskScratch = new Uint8Array(grid.zone.length);
  const fineCellsScratch = new Uint8Array(grid.zone.length);
  let layoutsTested = 0;

  const verifyFineBool = (stack: readonly Pose[]): boolean => {
    if (!stack.length) return false;
    if (wasm) {
      return wasm.validateWhiteStack(stack, grid, threshold, activeCyanMode, fineMaskScratch, fineCellsScratch) !== null;
    }
    return verifyWhiteTs(stack, grid, threshold, activeCyanMode) !== null;
  };

  const verifyCoarseFast = (stack: readonly Pose[]): PinwheelVerifyResult | null => {
    if (!stack.length) return null;
    layoutsTested++;
    if (wasm) {
      const m = wasm.validateWhiteStack(stack, shape.grid, threshold, activeCyanMode, coarseMask, coarseCells);
      if (!m) return null;
      return {
        coveredRatio: m.coveredRatio,
        leakRatio: m.leakRatio,
        mask: coarseMask.slice(),
        cells: coarseCells.slice(),
      };
    }
    const v = verifyWhiteTs(stack, shape.grid, threshold, activeCyanMode);
    if (!v) return null;
    return {
      coveredRatio: v.best.coveredRatio,
      leakRatio: v.best.leakRatio,
      mask: v.mask,
      cells: v.diagnostic.cells,
    };
  };

  let champion: Verified | undefined;
  let poses: Pose[] = [];
  let lastUpdate = -Infinity;
  let bestScore = -Infinity;
  let removalCursor = 0;
  let cleanSeedActive = false;
  let cleanSeedGrid: Grid | undefined;

  const publishIfBetter = (
    stack: Pose[],
    checked: WhiteVerification,
    forceFewer: boolean,
    passNum: number,
    phase: 'verify' | 'patch' | 'compact',
  ) => {
    const score = whiteScore(checked.best, shape.extent, cap, penalizeColor, third)
      - (strategy === 'C' && !third ? 10 * Math.max(0, checked.best.leakRatio - 0.008) : 0);
    const { gain, fewer } = classifyWhiteReplacement(champion?.result, checked.best, {
      forceFewer, third, live, phase, singlePocket: pockets.length === 1,
      previousCount: poses.length, nextCount: stack.length, previousScore: bestScore, score
    });
    if (!fewer && !gain && score <= bestScore) return false;
    if (cleanSeedActive) {
      // Never expose a coloured warm-up layout as the first preview.
      // A separate 4× screen catches thin leaks missed by the normal grid;
      // the precision worker retains its independent 8× acceptance.
      if (checked.best.leakSamples) return false;
      cleanSeedGrid ??= makeGrid(shape.polygon, shape.dumps ?? shape.dump, grid.step / 4);
      const fineSeed = verify(stack, cleanSeedGrid, threshold, wasm, activeCyanMode);
      if (!fineSeed || fineSeed.best.leakSamples || fineSeed.best.spillSamples) return false;
    }
    const result: BlackFillV2Result = {
      ...checked.best,
      decorations: stack.slice().reverse().map(layer),
    };
    const next: Verified = { result, grid, mask: checked.mask };
    if (fewer && (!champion || !lossless(champion, next))) return false;
    if (fewer && champion) result.originalLayerCount = champion.result.originalLayerCount;
    bestScore = score;
    poses = stack;
    champion = next;
    const elapsedMs = performance.now() - start;
    lastUpdate = elapsedMs;
    control.onProgress?.({
      phase,
      layouts: layoutsTested,
      pass: passNum,
      elapsedMs,
      best: result,
      diagnostic: checked.diagnostic,
    });
    return true;
  };

  const gapSchedules = concentrateCyan ? [0.98, 0.9, 1.04, 0.84, 1.09, 0.97] :
    third ? [0.98, 0.9, 1.04, 0.84] : [1.0, 1.08, 0.92, 1.15];
  const blockSchedules = [
    [24, 42],
    [18, 32, 48],
    [20, 36],
    [26, 46],
  ];
  const angleBases = [0, Math.PI / 12, Math.PI / 6, Math.PI / 4];
  const leakWeight = third ? (concentrateCyan ? 0.55 : 0.22) : 0.42;
  const aborted = () => Boolean(control.signal?.aborted);
  // Stop is terminal. During a cascade, preserve the first preview before
  // polling again. Explicit cancellation still interrupts immediately.
  let stopRequested = false;
  const stopped = () => (stopRequested ||= !!control.stop?.());
  const stopCascade = () => aborted() || (!!champion && stopped());
  // Smoothly scale rounds & deadlines with layer cap (no cap <= 220 cliff).
  const fullCascadeRounds = Math.min(26, Math.max(8, Math.ceil(cap / 12)));
  const fullCascadeMs = Math.min(4200, Math.max(1400, 1000 + cap * 10));

  // Compute polygon centroid -> focus direction so sweeps naturally funnel tails into the dump zone.
  const polyMean = whitePolygonMean(shape.polygon);
  const { x: polyCx, y: polyCy } = polyMean;
  const pockets = shape.foci?.length ? shape.foci : [shape];
  let passShape = shape;
  let focusAngle = 0;
  // Keep the straight sweep in the mix for thin Third strips. Royal's
  // orange tips are better hidden by planning those strips outside-in.
  const centered = Math.hypot(shape.focus.x - polyCx, shape.focus.y - polyCy) < shape.radius;
  const thin = shape.grid.total * shape.grid.step ** 2 < 0.4 * shape.extent ** 2;
  const live = request.mode === 'search' && cap >= 16 && (concentrateCyan || !third);
  const preferOutsideIn = centered && (third ? !thin : thin);
  let strategy = control.strategy ?? (!live ? 'A' : preferOutsideIn ? 'B' : 'C');
  // Large Royal layouts around an off-centre pocket often start with
  // coarse high-coverage but coloured strips. A smaller independent
  // first construction can supply a clean verified launchpad instead.
  const startingCap = cap;
  const startingStrategy = strategy;
  let trySmallRoyalSeed = !control.strategy && live && !third && !centered &&
    pockets.length === 1 && cap >= 200 && hasNarrowWhitePocket(shape);
  // A centered pocket and a straight boundary give the axial sweep a
  // reliable first direction. Keep the fitted passes for later refinements.
  const axialStart = centered &&
    shape.polygon.every((p, i) => {
      const q = shape.polygon[(i + 1) % shape.polygon.length];
      return Math.abs(p.x - q.x) < 1e-6 || Math.abs(p.y - q.y) < 1e-6;
    });

  const liveRoundReporter = (passNum: number, phase: 'verify' | 'patch') => {
    let lastLive = performance.now();
    return (stack: Pose[], ev: PinwheelVerifyResult) => {
      const now = performance.now();
      if (now - lastLive < 850) return;
      if (champion && coarseWhiteScore(ev, penalizeColor, third) <= bestScore * 0.95) return;
      const fineCheck = verify(stack, grid, threshold, wasm, activeCyanMode);
      if (fineCheck) {
        publishIfBetter(stack, fineCheck, false, passNum, phase);
      }
      lastLive = performance.now();
    };
  };

  let spiralIndex = 0;
  let slideIndex = 0;
  const refineSpiral = (passNum: number) => {
    const deadline = performance.now() + (contour ? 850 : 450);
    for (let i = 0; i < (contour ? 480 : 240) && performance.now() < deadline && !aborted(); i++) {
      if (stopped()) return true;
      const trial = contour && i % 2 ? slideWhiteEdge(poses, passShape, contour, ++slideIndex)
        : spiralTrial(poses, passShape, ++spiralIndex);
      if (!trial || !champion) continue;
      const prev = champion.result;
      const coarse = verifyCoarseFast(trial);
      if (!coarse || coarse.coveredRatio + 0.006 < prev.coveredRatio ||
          coarse.leakRatio > prev.leakRatio + 0.005) continue;
      const fine = verify(trial, grid, threshold, wasm, activeCyanMode);
      if (!fine || fine.best.coveredRatio <= prev.coveredRatio ||
          fine.best.leakRatio > Math.max(0.001, prev.leakRatio)) continue;
      publishIfBetter(trial, fine, false, passNum, 'patch');
    }
  };

  // Adjust a whole aligned run together, keeping its internal overlaps intact.
  // Shorter windows let a curved boundary or a partially covered tail move independently.
  let stretchIndex = 0;
  let refineIndex = 0;
  const refineRuns = (passNum: number) => {
    const limit = performance.now() + 320;
    for (let k=0; k<32 && champion && performance.now()<limit && !aborted(); k++) {
      if (stopped()) return true;
      const trial = stretchWhiteRun(poses,passShape,{...spec,contour},stretchIndex++);
      if (!trial) continue;
      layoutsTested++;
      const checked = verify(trial,grid,threshold,wasm,activeCyanMode);
      if (checked && checked.best.coveredRatio>champion.result.coveredRatio &&
          checked.best.leakSamples<=champion.result.leakSamples &&
          checked.best.largestLeakArea<=champion.result.largestLeakArea) {
        publishIfBetter(trial,checked,false,passNum,'patch');
      }
    }
    for (let probe = 0; probe < 120 && performance.now() < limit && !aborted(); probe++) {
      if (!poses.length) break;
      if (stopped()) return true;
      const n = ++refineIndex;
      const i = Math.floor(((n * 0.61803398875) % 1) * poses.length);
      const anchor = poses[i];
      const aligned = (p: Pose) => p.deg === anchor.deg && p.sx * anchor.sx > 0 && p.sy * anchor.sy > 0;
      let lo = i, hi = i;
      const span = [0, 3, 7, poses.length][n % 4];
      while (lo > 0 && i - lo < span && aligned(poses[lo - 1])) lo--;
      while (hi + 1 < poses.length && hi - i < span && aligned(poses[hi + 1])) hi++;
      const amount = [0.025, 0.07, 0.16, 0.008][Math.floor(n / 4) % 4];
      const axis = Math.floor(n / 16) % 2;
      const scale = 1 + (Math.floor(n / 32) % 3 === 2 ? -amount : amount);
      const candidate = poses.slice();
      let valid = true;
      for (let j = lo; j <= hi; j++) {
        const p = poses[j];
        const u = axis ? -p.sin : p.cos, v = axis ? p.cos : p.sin;
        const delta = ((p.x - anchor.x) * u + (p.y - anchor.y) * v) * (scale - 1);
        const q = place(p.m, { x: p.x + delta * u, y: p.y + delta * v },
          axis ? p.sx : p.sx * scale, axis ? p.sy * scale : p.sy, p.deg * Math.PI / 180, { x: 0, y: 0 });
        if (!contained(q, shape)) { valid = false; break; }
        candidate[j] = q;
      }
      if (!valid || !champion) continue;
      const trial = verifyCoarseFast(candidate);
      if (!trial || trial.coveredRatio < champion.result.coveredRatio - 0.008 ||
          trial.leakRatio > champion.result.leakRatio + 0.005) continue;
      const fine = verify(candidate, grid, threshold, wasm, activeCyanMode);
      if (fine && fine.best.leakRatio <= champion.result.leakRatio &&
          fine.best.coveredRatio >= champion.result.coveredRatio) {
        publishIfBetter(candidate, fine, false, passNum, 'patch');
      }
    }
  };

  const runCompactStep = (passNum: number): boolean => {
    const probes = Math.min(12, poses.length);
    const compactDeadline = performance.now() + 800;
    let reduced = false;
    for (let t = 0; t < probes; t++) {
      if (control.signal?.aborted) return false;
      if (t > 0 && performance.now() >= compactDeadline) break;
      const idx =
        t === 0
          ? poses.length - 1
          : t === 1
            ? 0
            : Math.floor(((removalCursor++ * 0.6180339887) % 1) * poses.length);
      const candidate = poses.filter((_, i) => i !== idx);
      const coarseCheck = verifyCoarseFast(candidate);
      if (!coarseCheck) continue;
      if (champion && coarseCheck.leakRatio > champion.result.leakRatio + 1e-6) continue;
      const fineCheck = verify(candidate, grid, threshold, wasm, activeCyanMode);
      if (!fineCheck) continue;
      if (publishIfBetter(candidate, fineCheck, true, passNum, 'compact')) {
        reduced = true;
        break;
      }
    }
    return reduced;
  };

  let reversePass = 0;
  const searchOutsideIn = (pass: number, quick: boolean) => {
    const seed = offset + reversePass++ * stride;
    const angle = seed % 3 === 0 ? 0 : focusAngle + seed * 2.39996323;
    const inspect = (stack: Pose[]) => {
      const checked = verify(stack, grid, threshold, wasm, activeCyanMode);
      if (checked) publishIfBetter(stack, checked, false, pass + 1, 'verify');
    };
    const run = runPinwheelCascade([], null, passShape, material, spec, cap, verifyCoarseFast, {
      outsideIn: true,
      angles: angleRing(angle, quick && !third ? 8 : 16),
      gap: spec.baseGap * (third ? [0.98, 1.05, 0.9, 1][seed % 4] : [1.32, 1.16, 1.24, 1][seed % 4]),
      blockLims: quick && !third ? [24] : [[24, 42], [16, 32, 60], [36, 64]][seed % 3],
      maxRounds: quick ? 1 : fullCascadeRounds,
      leakWeight: third ? 0.55 : 0.9,
      lookaheadRounds: 0,
      deadlineMs: performance.now() + (quick ? 540 : 1100),
      verifyFine: concentrateCyan ? verifyFineBool : undefined,
      threshold, concentrateCyan: activeCyanMode,
      onEval: () => { layoutsTested++; },
      onRound: stack => { if (!champion) inspect(stack); },
      abortCheck: stopCascade,
    });
    if (run && !quick) inspect(run.stack);
  };

  const seedScreen = (leakCap: number, minScale = 0, screen = makeGrid(shape.polygon, shape.dumps ?? shape.dump, grid.step / 2)) => {
    const mask = new Uint8Array(screen.zone.length);
    const cells = new Uint8Array(screen.zone.length);
    return (stack: readonly Pose[]) => {
      if (minScale > 0 && stack.some(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) < minScale)) return false;
      if (wasm) {
        const r = wasm.validateWhiteStack(stack, screen, threshold, activeCyanMode, mask, cells);
        return !!r && r.leakRatio <= leakCap && !r.spillSamples;
      }
      const r = verifyWhiteTs(stack, screen, threshold, activeCyanMode);
      return !!r && r.best.leakRatio <= leakCap && !r.best.spillSamples;
    };
  };

  // A tiny pocket and a strict white threshold can leave the usual loose
  // fan/trunk proposals with no valid outward growth. Try a bounded, tighter
  // seed on just one worker, then resume the existing budgeted search.
  if (!control.strategy && live && third && cap >= 160 && offset === 0 &&
      shouldUseTightThirdSeed(shape, threshold, concentrateCyan) && !aborted() && !stopped()) {
    const leakCap = Math.max(0, request.options.maxLeakRatio ?? 0.0002);
    const minScale=resolveEffectiveMinScale(request.options.minDecoScale, shape.extent);
    const gpuFine={grid:makeGrid(shape.polygon,shape.dumps??shape.dump,grid.step/2),minScale,leakCap};
    const fineEnough = seedScreen(leakCap,minScale,gpuFine.grid);
    const publishSeed = (stack: Pose[]) => {
      const checked = verify(stack, grid, threshold, wasm, activeCyanMode);
      if (checked && checked.best.leakRatio <= leakCap) publishIfBetter(stack, checked, false, 1, 'verify');
    };
    // A near-centre pocket can keep constructing the longer seed. Leave
    // offset pockets on their original schedule; extending that search can
    // choose a larger but leakier D-shaped fan.
    const extendSeed = cap >= 320 && isNearCentralWhitePocket(shape, polyMean);
    const seed = await runThirdSeed(control.gpuSeed,[], null, shape, material, spec, Math.min(cap, 320), verifyCoarseFast, {
      outsideIn: true, angles: angleRing(0, 16), gap: 0.24, blockLims: [8, 16, 32, 48],
      maxRounds: 10, leakWeight: 10, lookaheadRounds: 0, targetGaps: true,
      threshold, concentrateCyan: activeCyanMode, verifyFine: fineEnough, gpuFine,
      deadlineMs: control.gpuSeed ? undefined : performance.now() + (extendSeed ? 6500 : 4500), abortCheck: stopCascade,
      onRound: (stack, ev) => {
        if (stack.length < 96) return;
        const previewDue = !champion || (!extendSeed || (champion.result.decorations.length < 200 && stack.length >= 200));
        if (!champion || (previewDue && ev.coveredRatio >= champion.result.coveredRatio + .02)) publishSeed(stack);
      },
      onEval: () => { layoutsTested++; }
    });
    if (seed) publishSeed(seed.stack);
    // Angular, small central pockets benefit from growing the established
    // launchpad before repeated precision checks. Leave compact disk-like
    // pockets on the original search path. The seed is already published.
    if (seed && extendSeed && cap >= 500 && seed.stack.length >= 320 &&
        hasNarrowWhitePocket(shape, 1.5) && !aborted() && !stopped()) {
      let anchor = seed;
      const high = cap >= 700;
      const constructionCap = unlimited ? Math.max(cap, high ? 1024 : 768) : cap;
      let misses = 0;
      for (let phase = 0; phase < (high ? 6 : 4) && constructionCap - anchor.stack.length >= 32 && !aborted() && !stopped(); phase++) {
        const grown = await runThirdSeed(control.gpuSeed,anchor.stack, anchor.eval, shape, material, spec,
          Math.min(constructionCap, anchor.stack.length + (phase === 1 ? 64 : 128)), verifyCoarseFast, {
            angles: angleRing(phase % 2 * Math.PI / 16 + (misses ? Math.PI / 32 : 0), 16),
            gap: misses ? 0.20 : 0.24, blockLims: [8, 16, 32, 48],
            maxRounds: 4, leakWeight: 10, lookaheadRounds: 0, targetGaps: true,
            threshold, concentrateCyan: activeCyanMode, verifyFine: fineEnough, gpuFine,
            deadlineMs: control.gpuSeed ? undefined : performance.now() + 3500, abortCheck: stopCascade,
            onEval: () => { layoutsTested++; }
          });
        if (!grown || grown.stack.length <= anchor.stack.length) {
          if (!high || ++misses >= 2) break;
          continue;
        }
        misses = 0;
        if (unlimited) cap = Math.max(cap, grown.stack.length);
        if(!control.gpuSeed?.available)publishSeed(grown.stack);
        anchor = grown;
      }
      if(control.gpuSeed?.available)publishSeed(anchor.stack);
      if(control.gpuSeed && champion)return aborted()?null:champion.result;
    }
  }

  // Only the first coarse worker tries a clean constructed seed for a
  // compact-shaped pocket; preserve the other workers' independent search.
  if (!control.strategy && live && !third && offset === 0 && pockets.length === 1 &&
      shouldTryRoyalCentralSeed(shape, cap, centered) && !aborted() && !stopped()) {
    const cleanCoarse = (stack: readonly Pose[]) => {
      const r = verifyCoarseFast(stack);
      return r && r.leakRatio === 0 ? r : null;
    };
    const cleanFine = seedScreen(0);
    for (const outsideIn of [false, true]) {
      if (aborted() || stopped()) break;
      const run = runPinwheelCascade([], null, shape, material, spec, 100, cleanCoarse, {
        outsideIn, angles: angleRing(outsideIn ? Math.PI / 6 : Math.PI / 4, 16),
        gap: spec.baseGap * 1.3, blockLims: [8, 16, 32], maxRounds: 10,
        leakWeight: 4, lookaheadRounds: 0, threshold, concentrateCyan: activeCyanMode,
        targetGaps: true, verifyFine: cleanFine, maxCandidateLeakRatio: 0,
        deadlineMs: performance.now() + 900, abortCheck: stopCascade,
        onEval: () => { layoutsTested++; }
      });
      if (!run || run.eval.coveredRatio < 0.03) continue;
      const checked = verify(run.stack, grid, threshold, wasm, activeCyanMode);
      if (!checked) continue;
      // Reuse the narrow-seed publication gate (independent 4× zero leak).
      cleanSeedActive = true;
      const accepted = publishIfBetter(run.stack, checked, false, 1, 'verify');
      cleanSeedActive = false;
      cleanSeedGrid = undefined;
      if (accepted) break;
    }
  }

  for (let pass = 0; pass < passes; pass++) {
    if (control.signal?.aborted) return null;
    if (stopped()) break;

    // Only the first private construction is limited; the configured
    // hard cap and the original live strategy resume on the next pass.
    if (trySmallRoyalSeed && pass === 0) {
      cleanSeedActive = true;
      cap = 80;
      strategy = 'A';
    }
    if (unlimited && (poses.length >= cap - 16 || (pass > 0 && pass % 6 === 0))) cap += WHITE_WORKING_BUDGET_STEP;
    const seed = offset + pass * stride;
    // A worker stride may be divisible by the pocket count.
    const active = pockets[(offset + pass) % pockets.length];
    passShape = pockets.length > 1 ? { ...shape, focus: active.focus, radius: active.radius } : shape;
    focusAngle = Math.atan2(passShape.focus.y - polyCy, passShape.focus.x - polyCx);
    const isFiniteRun = Number.isFinite(passes);
    if (!control.strategy && strategy === 'B' && pass >= 2 && !champion) strategy = 'C';
    if (strategy === 'C' && pass === 0 && pockets.length === 1 && !champion) searchOutsideIn(pass, true);
    // Near the limit, spend several passes expanding and recycling the
    // current layout before paying for another independent construction.
    const nearLimit = !isFiniteRun && champion && poses.length >= cap * 0.96 &&
      champion.result.coveredRatio < request.options.targetCoverage;
    const doCompact =
      !!champion &&
      poses.length > 1 &&
      ((nearLimit && pass % 6 === 1) ||
        (isFiniteRun && passes >= 4 && (pass === passes - 1 || (pass >= 2 && pass % 2 === 0))) ||
        (!isFiniteRun && (pass >= 4 && pass % 5 === 4 || (poses.length >= cap - 1 && pass % 3 === 2))));

    const doPatch =
      !doCompact && !!champion && poses.length < cap && pass % 3 !== 0;

    if (doCompact && !isFiniteRun && (refineSpiral(pass + 1) || refineRuns(pass + 1))) break;
    if (doCompact) {
      const reduced = runCompactStep(pass + 1);
      if (!reduced) {
        const elapsedMs = performance.now() - start;
        if (elapsedMs - lastUpdate > 300) {
          control.onProgress?.({
            phase: 'compact',
            layouts: layoutsTested,
            pass: pass + 1,
            elapsedMs,
            best: champion?.result ?? null,
          });
          lastUpdate = elapsedMs;
        }
      }
    } else if ((strategy === 'B' && (pockets.length === 1 || pass % 2 === 1)) || (strategy === 'C' && pass % 4 === 1)) {
      searchOutsideIn(pass, false);
    } else if (doPatch) {
      // Black-algo-style continuous gap-targeted patching: directly aims steered shingles into
      // remaining red lobes & corners using any unused layer budget (including compacted budget).
      const baseAng = angleBases[seed % angleBases.length];
      const gap = spec.baseGap * gapSchedules[seed % gapSchedules.length];
      const remB = cap - poses.length;
      const patchLims = [Math.min(remB, 14), Math.min(remB, 26), Math.min(remB, 42)].filter(
        (l, idx, arr) => l >= 1 && arr.indexOf(l) === idx,
      );
      const initEval = verifyCoarseFast(poses);
      const patched = runPinwheelCascade(poses, initEval, passShape, material, spec, cap, verifyCoarseFast, {
        angles: angleRing(baseAng, 16),
        gap,
        blockLims: patchLims,
        maxRounds: Math.min(16, Math.max(4, Math.ceil(remB / 10))),
        leakWeight,
        lookaheadRounds: 1,
        deadlineMs: performance.now() + Math.min(2000, Math.max(900, 600 + remB * 8)),
        verifyFine: concentrateCyan ? verifyFineBool : undefined,
        targetGaps: true,
        threshold,
        concentrateCyan: activeCyanMode,
        onEval: () => { layoutsTested += 1; },
        onRound: liveRoundReporter(pass + 1, 'patch'),
        abortCheck: stopCascade,
      });
      if (patched && patched.stack.length > poses.length) {
        const fineCheck = verify(patched.stack, grid, threshold, wasm, activeCyanMode);
        if (fineCheck) {
          publishIfBetter(patched.stack, fineCheck, false, pass + 1, 'patch');
        } else if (patched.history.length > 1) {
          for (let h = patched.history.length - 2; h >= 0; h--) {
            const hCheck = verify(patched.history[h], grid, threshold, wasm, activeCyanMode);
            if (hCheck && publishIfBetter(patched.history[h], hCheck, false, pass + 1, 'patch')) {
              break;
            }
          }
        }
      }
    } else {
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
      const earlyBranches = live && pockets.length>1 && pass===0 && cap>=128 && !!contour;
      const runTrunkFirst = !earlyBranches && concentrateCyan && (pass === 0 ? offset % 2 === 0 : seed % 2 === 0);
      const builders: Array<typeof buildMultiPocketSeedTrunks> = [];
      if (pockets.length > 1) builders.push(buildMultiPocketSeedTrunks);
      if (runTrunkFirst) builders.push(buildPocketSeedTrunk);
      for (const build of builders) {
        if (stopCascade()) break;
        // Small opposing pockets need narrow anchors and a fitted rim.
        // Leave most layers for growth instead of filling the anchors first.
        const fitted = build === buildMultiPocketSeedTrunks && contour && cap >= 60;
        const budget = fitted ? Math.min(cap, pockets.length * 14) : cap;
        // Split workers between compact seeds and independent starts. With
        // one worker try independent starts first, then alternate on restarts.
        const separate = fitted && live && cap >= 128 &&
          (stride === 1 ? pass % 2 === 0 : (offset + pass) % 3 !== 0);
        const branch = separate ? growPocketBranches(passShape, material, { ...spec, contour }, cap,
          verifyCoarseFast, {
            angles: angleRing(0, 16),
            gap: Math.min(spec.baseGap, 0.38),
            blockLims: [16, 32],
            maxRounds: 2,
            leakWeight: 1.6,
            lookaheadRounds: 0,
            threshold,
            concentrateCyan: activeCyanMode,
            verifyFine: verifyFineBool,
            abortCheck: stopCascade,
            deadlineMs: performance.now() + passCascadeMs,
            onEval: () => { layoutsTested++; },
          }) : null;
        if (branch) {
          const checked = verify(branch.stack, grid, threshold, wasm, activeCyanMode);
          if (checked) publishIfBetter(branch.stack, checked, false, pass + 1, 'verify');
        }
        const trunk = branch ?? build(passShape, material, spec, budget, verifyCoarseFast, verifyFineBool, seed);
        if (trunk) {
          const start = branch ? (1 + seed % 2) * Math.PI / 80 : Math.PI / 32 + baseAng;
          const fromTrunk =
            trunk.stack.length < cap - 2
              ? runPinwheelCascade(trunk.stack, trunk.eval, passShape, material,
                  fitted ? { ...spec, contour } : spec, cap, verifyCoarseFast, {
                  angles: fitted ? angleRing(start, 32) : angleRing(baseAng, 16),
                  gap: fitted ? Math.min(spec.baseGap, 0.32) : gap,
                  blockLims: fitted ? [16, 32, 60] : lims,
                  maxRounds: earlyBranches ? 5 : fullCascadeRounds,
                  leakWeight: fitted ? 1.6 : leakWeight,
                  lookaheadRounds: fitted ? 0 : 2,
                  deadlineMs: fitted && isFiniteRun ? undefined : performance.now() + (fitted ? 3 : 1) * passCascadeMs,
                  verifyFine: verifyFineBool,
                  targetGaps: false,
                  threshold,
                  concentrateCyan: activeCyanMode,
                  onEval: () => { layoutsTested += 1; },
                  onRound: liveRoundReporter(pass + 1, 'verify'),
                  abortCheck: stopCascade,
                })
              : null;
          const winner = fromTrunk ?? trunk;
          // Publish the completed multi-pocket result before the next search
          // starts. The throttled progress callback can miss the last round.
          if (live && fitted) {
            const checked = verify(winner.stack, grid, threshold, wasm, activeCyanMode);
            if (checked) publishIfBetter(winner.stack, checked, false, pass + 1, 'verify');
          }
          trunkCovered = Math.max(trunkCovered, winner.eval.coveredRatio);
          candidates.push({
            stack: winner.stack,
            score: coarseWhiteScore(winner.eval, penalizeColor, third),
            history: fromTrunk?.history,
          });
        }
      }

      // 2) Full-polygon bases (Contour Vortex + Focus/Axis Sweeps) + Cascade (coverage / royal).
      let baseCovered = 0;
      if (!concentrateCyan) {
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
          const ev = verifyCoarseFast(b);
          if (!ev) continue;
          const sc = coarseWhiteScore(ev, penalizeColor, third);
          if (!bestBase || sc > bestBase.score) bestBase = { stack: b, eval: ev, score: sc };
        }

        if (bestBase) {
          const cascaded =
            bestBase.stack.length < cap - 3
              ? runPinwheelCascade(bestBase.stack, bestBase.eval, passShape, material, spec, cap, verifyCoarseFast, {
                  angles: angleRing(baseAng, 12),
                  gap,
                  blockLims: [16, 28],
                  maxRounds: Math.min(10, Math.max(4, Math.ceil((cap - bestBase.stack.length) / 14))),
                  leakWeight: third ? 0.3 : 0.5,
                  lookaheadRounds: 1,
                  deadlineMs: performance.now() + 900,
                  targetGaps: true,
                  threshold,
                  concentrateCyan: activeCyanMode,
                  onEval: () => { layoutsTested += 1; },
                  abortCheck: stopCascade,
                })
              : bestBase;
          const winner = cascaded ?? bestBase;
          baseCovered = winner.eval.coveredRatio;
          candidates.push({
            stack: winner.stack,
            score: coarseWhiteScore(winner.eval, penalizeColor, third),
          });
        }
      }

      // 1b) Pure Pinwheel Safe-Sink Cascade starting strictly from the orange dump zone.
      // Skip when trunk or coverage base already produced a strong full-polygon layout.
      // When pockets are disjoint, sample a half-step between the usual
      // 0 and 15 degree starts, without rewarding a projected bridge across gaps.
      const multiStart = pockets.length > 1 && pass === 0 && concentrateCyan && cap >= 60;
      const tryRim = contour && (multiStart || (seed % 3 !== 2 && cap >= 16 && !(axialStart && pass === 0)));
      const runPurePinwheel = concentrateCyan
        ? !runTrunkFirst || trunkCovered < 0.35
        : !third || baseCovered < 0.65;
      // Keep the straight sweep available when the pocket is too small for
      // the fitted edge, including one-pass previews with a small layer cap.
      for (const fitRim of [true, false]) {
        if (!fitRim && earlyBranches && candidates.some(c=>c.score>0.65)) continue;
        if (fitRim ? !tryRim : !runPurePinwheel || (pockets.length === 1 && tryRim && candidates.length)) continue;
        if (aborted()) return null;
        const pocketRim = multiStart && fitRim;
        const pwDeadline = !concentrateCyan && third ? 2400 : passCascadeMs;
        // Sample the hand-built Royal spacing (0.6 times local depth) and
        // adjacent intervals. Third needs a taper on its cyan-facing side.
        // Try the full span and the inner span without the two fringe rows.
        const runSpec = fitRim && contour ? { ...spec, contour,
          effectiveLen: seed % 6 === 4 ? Math.max(1, contour.height - 2) : spec.effectiveLen,
          taper: [0.014, 0.012, 0.016][Math.floor(seed / 3) % 3] }
          : third && grouped ? { ...spec, taper: 0.016 } : spec;
        const runGap = fitRim ? Math.min(spec.baseGap, [0.38, 0.36, 0.4, 0.42][Math.floor(seed / 6) % 4])
          : !third && grouped ? Math.min(0.7, spec.baseGap * (seed % 2 ? 1.16 : 1.35)) : gap;
        const startAngle = fitRim && (seed % 3 === 0 || seed % 6 === 4) ? 0 : baseAng;
        const schedule = pocketRim ? {
          angles: angleRing(Math.PI / 24, 16),
          gap: Math.min(spec.baseGap, 0.32),
          blockLims: [16, 32, 60],
          leakWeight,
          lookaheadRounds: 0,
        } : {
          angles: angleRing(startAngle, 16),
          gap: cap <= 50 ? runGap * 0.85 : runGap,
          blockLims: fitRim ? [16, 28, 44] : cap <= 50 ? [Math.min(cap, 18), Math.min(cap, 28)] : lims,
          leakWeight: fitRim ? 1 : leakWeight,
          lookaheadRounds: fitRim ? 1 : 2,
        };
        const cascadeSpec = pocketRim && contour ? { ...spec, contour } : runSpec;
        const pinwheel = runPinwheelCascade([], null, passShape, material, cascadeSpec, cap, verifyCoarseFast, {
          ...schedule,
          seedPerPocket: pockets.length > 1,
          maxRounds: fullCascadeRounds,
          deadlineMs: performance.now() + (pocketRim ? (earlyBranches ? 3 : 2) * pwDeadline : pwDeadline),
          verifyFine: concentrateCyan ? verifyFineBool : undefined,
          targetGaps: false,
          threshold,
          concentrateCyan: activeCyanMode,
          onEval: () => { layoutsTested += 1; },
          onRound: liveRoundReporter(pass + 1, 'verify'),
          abortCheck: stopCascade,
        });
        if (pinwheel) {
          candidates.push({
            stack: pinwheel.stack,
            score: coarseWhiteScore(pinwheel.eval, penalizeColor, third),
            history: pinwheel.history,
          });
        }
      }

      if (pockets.length > 1 && pass === 0 && concentrateCyan && !stopped()) searchOutsideIn(pass, false);
      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates) {
        const fineCheck = verify(cand.stack, grid, threshold, wasm, activeCyanMode);
        if (fineCheck) {
          publishIfBetter(cand.stack, fineCheck, false, pass + 1, 'verify');
          continue;
        }
        // If the final cascade round tripped a fine-grid cyan spike, walk back to the deepest valid round.
        if (cand.history) {
          let found = false;
          for (let h = cand.history.length - 2; h >= 0; h--) {
            const hCheck = verify(cand.history[h], grid, threshold, wasm, activeCyanMode);
            if (hCheck) {
              publishIfBetter(cand.history[h], hCheck, false, pass + 1, 'verify');
              found = true;
              break;
            }
          }
          if (found) break;
        }
      }
      // Automatic fallback ONLY for extreme tiny-dump shapes where strict cyan=36 yielded zero valid solutions.
      if (!champion && concentrateCyan && activeCyanMode === 1) {
        activeCyanMode = fallbackCyanCap;
      }
    }

    if (champion && champion.result.coveredRatio < request.options.targetCoverage &&
        (doCompact || doPatch || (pass > 0 && poses.length >= cap) ||
          (pass === 0 && !isFiniteRun))) {
      const deadline = performance.now() + 620;
      const done = () => stopCascade() || performance.now() >= deadline;
      for (let i = 0; i < 8 && !done(); i++) {
        const before: Verified = champion;
        repairWhiteBudget(poses, passShape, grid, before.mask, {...spec, contour}, threshold,
          cap, seed*11+i, done, (trial, kind) => {
            if (!trial.length || trial.length > cap || done()) return false;
            layoutsTested++;
            const checked = verify(trial,grid,threshold,wasm,activeCyanMode);
            if (!checked) return false;
            const recycle = kind === 'recycle';
            if (!recycle && (checked.best.coveredRatio <= before.result.coveredRatio ||
                checked.best.leakSamples > before.result.leakSamples ||
                checked.best.largestLeakArea > before.result.largestLeakArea)) return false;
            const accepted = publishIfBetter(trial,checked,recycle,pass+1,recycle?'compact':'patch');
            if (accepted) control.onWhiteRepair?.(kind);
            return accepted;
          });
        if (champion === before || champion.result.coveredRatio >= request.options.targetCoverage) break;
      }
    }

    if (champion && pockets.length>1 && contour && pass>=2 && pass%3===2 &&
        champion.result.coveredRatio<request.options.targetCoverage && !stopCascade()) {
      // A replacement can expose another useful pocket. Recompute the
      // mask and removal order after each gain, within one time slice.
      const deadline=performance.now()+6500;
      for (let round=0;round<3 && performance.now()<deadline && !stopCascade();round++) {
        const before: Verified=champion;
        pocketExtensions(poses,shape,grid,before.mask,{...spec,contour},cap,threshold,
          ()=>stopCascade() || performance.now()>=deadline,run=>{
            layoutsTested++;
            return verifyFineBool(run);
          },trial=>{
            layoutsTested++;
            const fine=verify(trial,grid,threshold,wasm,activeCyanMode);
            if (!fine || fine.best.coveredRatio<=before.result.coveredRatio ||
                fine.best.leakSamples>before.result.leakSamples ||
                fine.best.largestLeakArea>before.result.largestLeakArea || fine.best.spillSamples) return false;
            if (!publishIfBetter(trial,fine,false,pass+1,'patch')) return false;
            control.onWhiteRepair?.('branch');
            return true;
          });
        if (before===champion || champion.result.coveredRatio>=request.options.targetCoverage) break;
      }
    }

    if (cleanSeedActive) {
      cleanSeedActive = false;
      trySmallRoyalSeed = false;
      cleanSeedGrid = undefined;
      cap = startingCap;
      strategy = startingStrategy;
      if (!champion) {
        // A rejected warm-up must not skip the ordinary first pass.
        pass--;
        continue;
      }
      bestScore = whiteScore(champion.result, shape.extent, cap, penalizeColor, third)
        - (strategy === 'C' ? 10 * Math.max(0, champion.result.leakRatio - 0.008) : 0);
    }
    const elapsedMs = performance.now() - start;
    if (elapsedMs - lastUpdate > 300) {
      control.onProgress?.({
        phase: doCompact ? 'compact' : doPatch ? 'patch' : 'verify',
        layouts: layoutsTested,
        pass: pass + 1,
        elapsedMs,
        best: champion?.result ?? null,
      });
      lastUpdate = elapsedMs;
    }
    if (!champion && isFiniteRun && pass >= 11) break;
    if (pass + 1 < passes) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return control.signal?.aborted ? null : champion?.result ?? null;
}
