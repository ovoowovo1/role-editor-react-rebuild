import { ALPHA_MSE_WEIGHT, INV_255 } from './contracts';
import type { AutoCreateDiagnosticsCollector } from './diagnostics';
import type { BBox, Candidate, TransformedImage } from './internalTypes';
import { BinaryMaskIndex, pixelOffset } from './numericCore';
import { candidateContainmentMode } from './containment';

export function replacePartialSseCannotBeat(
  beforeSse: number,
  partialAfterSse: number,
  denominator: number,
  incumbentGainMse: number
): boolean {
  return (beforeSse - partialAfterSse) / denominator <= incumbentGainMse;
}

export function alphaOverPatch(
  dst: Float32Array,
  dstWidth: number,
  src: TransformedImage,
  srcX: number,
  srcY: number,
  dstX: number,
  dstY: number,
  width: number,
  height: number
): void {
  for (let y = 0; y < height; y += 1) {
    const sourceY = srcY + y;
    const start = Math.max(srcX, src.alphaRowStart[sourceY]);
    const end = Math.min(srcX + width, src.alphaRowEnd[sourceY]);
    if (end <= start) continue;
    for (let sourceX = start; sourceX < end; sourceX += 1) {
      const srcOffset = pixelOffset(src.width, sourceX, sourceY);
      const alphaByte = src.data[srcOffset + 3];
      if (alphaByte <= 0) continue;
      const dstOffset = pixelOffset(dstWidth, dstX + sourceX - srcX, dstY + y);
      if (alphaByte === 255) {
        dst[dstOffset] = src.data[srcOffset];
        dst[dstOffset + 1] = src.data[srcOffset + 1];
        dst[dstOffset + 2] = src.data[srcOffset + 2];
        dst[dstOffset + 3] = 255;
        continue;
      }
      const srcA = alphaByte * INV_255;
      const inv = 1 - srcA;
      dst[dstOffset] = src.data[srcOffset] * srcA + dst[dstOffset] * inv;
      dst[dstOffset + 1] = src.data[srcOffset + 1] * srcA + dst[dstOffset + 1] * inv;
      dst[dstOffset + 2] = src.data[srcOffset + 2] * srcA + dst[dstOffset + 2] * inv;
      dst[dstOffset + 3] = (srcA + (dst[dstOffset + 3] / 255) * inv) * 255;
    }
  }
}

export function alphaOverFull(
  canvas: Float32Array,
  canvasWidth: number,
  bbox: BBox,
  rgba: TransformedImage
): void {
  alphaOverPatch(canvas, canvasWidth, rgba, 0, 0, bbox[0], bbox[1], rgba.width, rgba.height);
}

export function copyPatchToCanvas(
  canvas: Float32Array,
  canvasWidth: number,
  patch: Float32Array,
  bbox: BBox
): void {
  const [left, top, right, bottom] = bbox;
  const patchWidth = right - left;
  for (let y = top; y < bottom; y += 1) {
    const patchOffset = pixelOffset(patchWidth, 0, y - top);
    const canvasOffset = pixelOffset(canvasWidth, left, y);
    canvas.set(patch.subarray(patchOffset, patchOffset + patchWidth * 4), canvasOffset);
  }
}

export function maskedSseFull(
  canvas: Float32Array,
  targetPremult: Float32Array,
  maskIndex: BinaryMaskIndex,
  width: number,
  bbox: BBox
): number {
  const [left, top, right, bottom] = bbox;
  let sse = 0;
  for (let y = top; y < bottom; y += 1) {
    const range = maskIndex.rowVisibleRange(y, left, right);
    if (!range) continue;
    for (let x = range[0]; x < range[1]; x += 1) {
      const pixel = y * width + x;
      if (!maskIndex.isSet(pixel)) continue;
      const offset = pixel * 4;
      const dr = canvas[offset] - targetPremult[offset];
      const dg = canvas[offset + 1] - targetPremult[offset + 1];
      const db = canvas[offset + 2] - targetPremult[offset + 2];
      const da = canvas[offset + 3] - targetPremult[offset + 3];
      sse += dr * dr + dg * dg + db * db + ALPHA_MSE_WEIGHT * da * da;
    }
  }
  return sse;
}

export function maskedSsePatch(
  patch: Float32Array,
  targetPremult: Float32Array,
  maskIndex: BinaryMaskIndex,
  width: number,
  bbox: BBox,
  diagnostics: AutoCreateDiagnosticsCollector | null,
  stopAt = Number.POSITIVE_INFINITY,
  beforeSse = 0,
  incumbentGainMse = Number.POSITIVE_INFINITY,
  denominator = 1
): number {
  const [left, top, right, bottom] = bbox;
  const patchWidth = right - left;
  let sse = 0;
  for (let y = top; y < bottom; y += 1) {
    const range = maskIndex.rowVisibleRange(y, left, right);
    if (!range) continue;
    for (let x = range[0]; x < range[1]; x += 1) {
      const pixel = y * width + x;
      if (!maskIndex.isSet(pixel)) continue;
      const patchOffset = pixelOffset(patchWidth, x - left, y - top);
      const targetOffset = pixel * 4;
      const dr = patch[patchOffset] - targetPremult[targetOffset];
      const dg = patch[patchOffset + 1] - targetPremult[targetOffset + 1];
      const db = patch[patchOffset + 2] - targetPremult[targetOffset + 2];
      const da = patch[patchOffset + 3] - targetPremult[targetOffset + 3];
      sse += dr * dr + dg * dg + db * db + ALPHA_MSE_WEIGHT * da * da;
      if (
        sse >= stopAt &&
        replacePartialSseCannotBeat(beforeSse, sse, denominator, incumbentGainMse)
      ) {
        diagnostics?.add('replaceAfterSseEarlyRejected');
        return sse;
      }
    }
  }
  return sse;
}

export interface EvaluateCandidateContext {
  canvas: Float32Array;
  targetPremult: Float32Array;
  mask: Uint8Array;
  placementMask: Uint8Array;
  maskIndex: BinaryMaskIndex;
  placementMaskIndex: BinaryMaskIndex;
  width: number;
  height: number;
  globalDen: number;
  tilePenaltyMse: number;
  diagnostics: AutoCreateDiagnosticsCollector | null;
  onPixelEvaluated?: () => void;
}

export function evaluateCandidateCore(
  ctx: EvaluateCandidateContext,
  candidate: Candidate,
  incumbentScore: number
): Candidate | null {
  const [left, top, right, bottom] = candidate.bbox;
  if (candidate.rgba.width !== right - left || candidate.rgba.height !== bottom - top) return null;

  let beforeSse = 0;
  const rgba = candidate.rgba;
  const sourceData = rgba.data;
  const { canvas, targetPremult: target, mask, placementMask, width, height, diagnostics } = ctx;
  if (rgba.alphaSum <= 0) return null;

  const containmentMode = candidateContainmentMode(
    rgba,
    candidate.bbox,
    placementMask,
    width,
    height,
    ctx.placementMaskIndex
  );
  if (containmentMode === 'invalid') {
    diagnostics?.add('containmentRejected');
    return null;
  }
  if (containmentMode === 'fast') diagnostics?.add('containmentFastAccepted');
  else diagnostics?.add('containmentFallbacks');

  const [alphaLeft, alphaTop, alphaRight, alphaBottom] = rgba.alphaBounds;
  const visibleBounds: BBox = [
    left + alphaLeft,
    top + alphaTop,
    left + alphaRight,
    top + alphaBottom
  ];
  if (ctx.maskIndex.count(visibleBounds) <= 0) return null;

  let containmentPixelsChecked = 0;

  for (let localY = 0; localY < rgba.height; localY += 1) {
    const spanStart = rgba.alphaRowStart[localY];
    const spanEnd = rgba.alphaRowEnd[localY];
    if (spanEnd <= spanStart) continue;
    const y = top + localY;
    let srcOffset = (localY * rgba.width + spanStart) * 4;
    let pixel = y * width + left + spanStart;
    for (let localX = spanStart; localX < spanEnd; localX += 1, srcOffset += 4, pixel += 1) {
      const alphaByte = sourceData[srcOffset + 3];
      if (alphaByte <= 0) continue;
      if (containmentMode === 'scan') {
        containmentPixelsChecked += 1;
        if (!placementMask[pixel]) {
          diagnostics?.add('containmentPixelsChecked', containmentPixelsChecked);
          diagnostics?.add('containmentRejected');
          return null;
        }
      }
      if (!mask[pixel]) continue;
      ctx.onPixelEvaluated?.();
      const offset = pixel * 4;
      const beforeR = canvas[offset];
      const beforeG = canvas[offset + 1];
      const beforeB = canvas[offset + 2];
      const beforeA = canvas[offset + 3];
      const dr = beforeR - target[offset];
      const dg = beforeG - target[offset + 1];
      const db = beforeB - target[offset + 2];
      const da = beforeA - target[offset + 3];
      beforeSse += dr * dr + dg * dg + db * db + ALPHA_MSE_WEIGHT * da * da;
    }
  }
  if (containmentPixelsChecked > 0) {
    diagnostics?.add('containmentPixelsChecked', containmentPixelsChecked);
  }

  const penalty = ctx.tilePenaltyMse;
  const denominator = Math.max(1, ctx.globalDen);
  const upperScore = beforeSse / denominator - penalty;
  if (upperScore <= incumbentScore) {
    diagnostics?.add('candidateUpperBoundRejected');
    return null;
  }

  let afterSse = 0;
  const afterSseLimit = incumbentScore === Number.NEGATIVE_INFINITY
    ? Number.POSITIVE_INFINITY
    : beforeSse - (incumbentScore + penalty) * denominator;
  for (let localY = 0; localY < rgba.height; localY += 1) {
    const spanStart = rgba.alphaRowStart[localY];
    const spanEnd = rgba.alphaRowEnd[localY];
    if (spanEnd <= spanStart) continue;
    const y = top + localY;
    let srcOffset = (localY * rgba.width + spanStart) * 4;
    let pixel = y * width + left + spanStart;
    for (let localX = spanStart; localX < spanEnd; localX += 1, srcOffset += 4, pixel += 1) {
      const alphaByte = sourceData[srcOffset + 3];
      if (alphaByte <= 0 || !mask[pixel]) continue;
      const offset = pixel * 4;
      const beforeR = canvas[offset];
      const beforeG = canvas[offset + 1];
      const beforeB = canvas[offset + 2];
      const beforeA = canvas[offset + 3];
      let afterR: number;
      let afterG: number;
      let afterB: number;
      let afterA: number;
      if (alphaByte === 255) {
        afterR = sourceData[srcOffset];
        afterG = sourceData[srcOffset + 1];
        afterB = sourceData[srcOffset + 2];
        afterA = 255;
      } else {
        const srcA = alphaByte * INV_255;
        const inv = 1 - srcA;
        afterR = sourceData[srcOffset] * srcA + beforeR * inv;
        afterG = sourceData[srcOffset + 1] * srcA + beforeG * inv;
        afterB = sourceData[srcOffset + 2] * srcA + beforeB * inv;
        afterA = (srcA + beforeA * INV_255 * inv) * 255;
      }
      const ar = afterR - target[offset];
      const ag = afterG - target[offset + 1];
      const ab = afterB - target[offset + 2];
      const aa = afterA - target[offset + 3];
      afterSse += ar * ar + ag * ag + ab * ab + ALPHA_MSE_WEIGHT * aa * aa;
      if (
        afterSse >= afterSseLimit &&
        (beforeSse - afterSse) / denominator - penalty <= incumbentScore
      ) {
        diagnostics?.add('candidateAfterSseEarlyRejected');
        return null;
      }
    }
  }

  candidate.sseBefore = beforeSse;
  candidate.sseAfter = afterSse;
  candidate.globalGainMse = (beforeSse - afterSse) / denominator;
  candidate.score = candidate.globalGainMse - penalty;
  return candidate;
}
