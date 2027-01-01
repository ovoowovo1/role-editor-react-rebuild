import { composite } from './compositor';
import { LEAK_BRIGHTNESS_PAD, LEAK_MIN_ALPHA } from './pixelClassification';
import { ensureBlackFillWasm } from './wasmKernel';
import { hasNarrowWhitePocket, resolveMaxOutsideCyan, type PinwheelVerifyResult } from './whiteFillGeometry';
import type { BlackFillV2Result, Grid, Pose, Shape } from './types';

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

export function verifyWhite(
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

export function whiteBaseScore(
  coveredRatio: number,
  leakRatio: number,
  penalizeColor: boolean,
  isThird = true
): number {
  const denom = Math.max(1e-6, coveredRatio + leakRatio);
  const purity = coveredRatio / denom;
  if (!penalizeColor) {
    return coveredRatio * (0.85 + 0.15 * purity) - 0.28 * leakRatio;
  }
  const leakW = isThird ? 1.8 : 2.25;
  return coveredRatio * (0.6 + 0.4 * purity * purity) - leakW * leakRatio;
}

export function whiteScore(
  b: Pick<BlackFillV2Result, 'coveredRatio' | 'leakRatio' | 'lineLength' | 'originalLayerCount'>,
  extent: number,
  cap: number,
  penalizeColor: boolean,
  isThird = true,
) {
  const base = whiteBaseScore(b.coveredRatio, b.leakRatio, penalizeColor, isThird);
  const seamNorm = (b.lineLength ?? 0) / Math.max(1, extent);
  const layerNorm = b.originalLayerCount / Math.max(1, cap);
  if (!penalizeColor) {
    return base - 0.03 * seamNorm - 0.01 * layerNorm;
  }
  const seamW = isThird ? 0.12 : 0.05;
  return base - seamW * seamNorm - 0.01 * layerNorm;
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

export function coarseWhiteScore(
  ev: Pick<PinwheelVerifyResult, 'coveredRatio' | 'leakRatio'>,
  penalizeColor: boolean,
  isThird: boolean,
) {
  return whiteBaseScore(ev.coveredRatio, ev.leakRatio, penalizeColor, isThird);
}

export function angleRing(base: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(base + (i * Math.PI * 2) / count);
  return out;
}

export { hasNarrowWhitePocket } from './whiteFillGeometry';

export function shouldTryRoyalCentralSeed(shape: Pick<Shape, 'dump' | 'radius'>, cap: number, centered: boolean) {
  return centered && cap >= 300 && !hasNarrowWhitePocket(shape);
}

