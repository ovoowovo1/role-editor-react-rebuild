import { backdropPixels } from './backdrop';
import { composite, contained, layer } from './compositor';
import { largestLeakArea as measureLargestLeak } from './largestLeakArea';
import { BLACK_CHROMA_LIMIT, isColorLeak, isSolidBlack, LEAK_BRIGHTNESS_PAD, LEAK_CHROMA_LIMIT, LEAK_MIN_ALPHA } from './pixelClassification';
import { makeGrid } from './shapeAnalysis';
import type { BlackFillV2Result, Checkpoint, FillRequest, Grid, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

export { BLACK_CHROMA_LIMIT, isColorLeak, isSolidBlack, LEAK_BRIGHTNESS_PAD, LEAK_CHROMA_LIMIT, LEAK_MIN_ALPHA };

export const MAX_LEAK = 0.0002;
export const MAX_PATCH = 0.04;

/** Exact premultiplied RGB penalty over backdropRgba for Stage B local optimizers. */
export function backdropBlendPenalty(r: number, g: number, b: number, a: number, limit: number, contrast: number, bg?: Float32Array, k = 0) {
  if (!bg) return Math.max(0, contrast * (1 - a)) ** 2;
  const remain = 1 - a;
  const R = r + bg[k] * remain,
    G = g + bg[k + 1] * remain,
    B = b + bg[k + 2] * remain;
  const hi = Math.max(R, G, B),
    chroma = hi - Math.min(R, G, B);
  const excess = Math.max(0, hi - limit, chroma - BLACK_CHROMA_LIMIT) / 255;
  return excess * excess;
}

// Worker-private: never transfer these fine masks to the preview.
export interface Verified {
  result: BlackFillV2Result;
  mask: Uint8Array;
  grid: Grid;
}

export const BLACK = 1;
const EXPOSED = 2,
  LEAK = 4,
  VISIBLE = 8;

// The backdrop stores premultiplied RGBA in byte units. Measure visible
// light, including very low-alpha foreground pixels, against black.
export function visibleFlags(r: number, g: number, b: number, a: number, limit: number, bg?: Float32Array, k = 0) {
  const opacity = a / 255,
    remain = 1 - opacity;
  const R = Math.round(r * opacity + (bg?.[k] ?? 0) * remain);
  const G = Math.round(g * opacity + (bg?.[k + 1] ?? 0) * remain);
  const B = Math.round(b * opacity + (bg?.[k + 2] ?? 0) * remain);
  const hi = Math.max(R, G, B);
  if (hi <= limit && hi - Math.min(R, G, B) <= BLACK_CHROMA_LIMIT) return 0;
  const fr = Math.round(r * opacity),
    fg = Math.round(g * opacity),
    fb = Math.round(b * opacity);
  const fhi = Math.max(fr, fg, fb);
  const intrinsic = fhi > limit || fhi - Math.min(fr, fg, fb) > BLACK_CHROMA_LIMIT;
  const exposed = bg && (!intrinsic || Math.max(R - fr, G - fg, B - fb) > limit);
  return VISIBLE | (exposed ? EXPOSED : 0);
}
export function isExposed(flags: number) {
  return (flags & EXPOSED) !== 0;
}
export function visibleCount(r: BlackFillV2Result) {
  return r.visibleColorSamples ?? r.leakSamples;
}

export function noExtraArtifacts(a: BlackFillV2Result, b: BlackFillV2Result) {
  return (
    !b.spillSamples &&
    b.leakSamples <= a.leakSamples &&
    b.largestLeakArea <= a.largestLeakArea &&
    b.exposedSamples <= a.exposedSamples &&
    b.backgroundLoss <= a.backgroundLoss
  );
}

export function lossless(before: Verified, after: Verified) {
  const a = before.result,
    b = after.result;
  if (b.coveredRatio < a.coveredRatio || !noExtraArtifacts(a, b) || before.mask.length !== after.mask.length) return false;
  for (let i = 0; i < before.mask.length; i++) {
    const changed = before.mask[i] ^ after.mask[i];
    if (changed & ((before.mask[i] & BLACK) | (after.mask[i] & (EXPOSED | LEAK | VISIBLE)))) return false;
  }
  return true;
}

export function measure(pixels: Uint8Array, grid: Grid, threshold: number, mask?: Uint8Array) {
  const { zone, width, step } = grid;
  const patches = new Uint8Array(zone.length);
  let covered = 0,
    leakSamples = 0,
    spillSamples = 0,
    largestLeakArea = 0;
  for (let i = 0; i < zone.length; i++) {
    const j = i * 4,
      a = pixels[j + 3];
    if (!zone[i]) {
      if (a >= 8) spillSamples++;
      continue;
    }
    if (zone[i] === 2 || a < LEAK_MIN_ALPHA) continue;
    if (isSolidBlack(pixels[j], pixels[j + 1], pixels[j + 2], a, threshold)) {
      covered++;
      if (mask) mask[i] = BLACK;
    }
    if (isColorLeak(pixels[j], pixels[j + 1], pixels[j + 2], a, threshold)) {
      patches[i] = 1;
      leakSamples++;
      if (mask) mask[i] |= LEAK;
    }
  }
  if (leakSamples) largestLeakArea = measureLargestLeak(patches, width, step);
  return {
    coveredRatio: covered / grid.total,
    leakRatio: leakSamples / grid.total,
    leakSamples,
    spillSamples,
    largestLeakArea
  };
}

export async function validator(shape: Shape, request: FillRequest, tick: Checkpoint, ownedGrids?: Set<Grid>) {
  const threshold = request.options.blackThreshold;
  // Keep the fine pass bounded for very large stage polygons; the outer hull
  // test remains continuous and independent of the sampling resolution.
  const fine = makeGrid(shape.polygon, shape.dumps ?? shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  ownedGrids?.add(fine);
  const bg = await backdropPixels(request, fine, tick);
  const pixels = new Uint8Array(fine.zone.length * 4);
  return async (stack: readonly Pose[]): Promise<Verified | null> => {
    const wasm = getBlackFillWasmSync();
    if (!stack.length || !fine.total || !(wasm ? wasm.allContained(shape, stack) : stack.every(p => contained(p, shape)))) return null;
    if (wasm) {
      const pause = tick('verify');
      if (pause) await pause;
      const mask = new Uint8Array(fine.zone.length);
      const res = wasm.validateStack(stack, fine, threshold, bg, mask);
      if (!res) return null;
      return {
        mask,
        grid: fine,
        result: { ...res, originalLayerCount: stack.length, decorations: stack.slice().reverse().map(layer) }
      };
    }
    pixels.fill(0);
    for (const p of stack) {
      composite([p], fine, pixels);
      const pause = tick('verify');
      if (pause) await pause;
    }
    const mask = new Uint8Array(fine.zone.length);
    const metrics = measure(pixels, fine, threshold, mask);
    if (metrics.spillSamples || metrics.leakRatio > MAX_LEAK || metrics.largestLeakArea >= MAX_PATCH || !metrics.coveredRatio) return null;
    let backgroundLoss = 0,
      exposedSamples = 0,
      visibleColorSamples = 0;
    for (let i = 0; i < mask.length; i++) {
      if (fine.zone[i] !== 1) continue;
      const k = i * 4,
        a = pixels[k + 3];
      const flags = visibleFlags(pixels[k], pixels[k + 1], pixels[k + 2], a, threshold, bg, k);
      mask[i] |= flags;
      if (flags & VISIBLE) visibleColorSamples++;
      if (flags & EXPOSED) exposedSamples++;
      if (bg) {
        const hi = Math.max(bg[k], bg[k + 1], bg[k + 2]);
        const strength = Math.max(hi - threshold, hi - Math.min(bg[k], bg[k + 1], bg[k + 2])) / 255;
        backgroundLoss += Math.max(0, strength * (1 - a / 255)) ** 2;
      }
    }
    return {
      mask,
      grid: fine,
      result: {
        ...metrics,
        visibleColorSamples,
        backgroundLoss: backgroundLoss / fine.total,
        exposedSamples,
        originalLayerCount: stack.length,
        decorations: stack.slice().reverse().map(layer)
      }
    };
  };
}

// 0 outside, 1 gap, 2 solid, 3 dump, 4 colour still owed. Never an editable layer.
export function diagnostic(stack: readonly Pose[], grid: Grid, threshold: number) {
  const pixels = composite(stack, grid);
  const cells = grid.zone.map((z, i) => {
    if (z !== 1) return z === 2 ? 3 : 0;
    const j = 4 * i;
    if (isColorLeak(pixels[j], pixels[j + 1], pixels[j + 2], pixels[j + 3], threshold)) return 4;
    return isSolidBlack(pixels[j], pixels[j + 1], pixels[j + 2], pixels[j + 3], threshold) ? 2 : 1;
  });
  return { width: grid.width, height: grid.height, cells };
}

// Downsample the accepted fine mask, keeping isolated defects visible.
export function verifiedDiagnostic({ grid, mask }: Verified) {
  const stride = Math.max(1, Math.ceil(Math.max(grid.width, grid.height) / 420));
  const width = Math.ceil(grid.width / stride),
    height = Math.ceil(grid.height / stride);
  const cells = new Uint8Array(width * height);
  const priority = [0, 3, 1, 2, 4, 5];
  for (let i = 0; i < mask.length; i++) {
    if (!grid.zone[i]) continue;
    const j = Math.floor(i / grid.width / stride) * width + Math.floor((i % grid.width) / stride);
    const v = grid.zone[i] === 2 ? 3 : mask[i] & EXPOSED ? 5 : mask[i] & (VISIBLE | LEAK) ? 4 : mask[i] & BLACK ? 2 : 1;
    if (priority[v] > priority[cells[j]]) cells[j] = v;
  }
  return { width, height, cells };
}
