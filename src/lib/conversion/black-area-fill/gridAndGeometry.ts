import { normalizeRotationDegrees } from '../../math';
import type { BlackFillMaterial } from '../blackAreaFillMaterials';
import {
  buildEdgeBboxes,
  pointInPolygon,
  type Vec2
} from '../pinOutlineGeometry';
import {
  MAX_ASPECT_RATIO,
  MAX_SOLVER_SCALE,
  MIN_ASPECT_RATIO,
  MIN_SOLVER_SCALE,
  UNIFIED_CONFIG,
  type FillGrid,
  type PlacementPose,
  type WorldAabb
} from './types';

export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export { normalizeRotationDegrees };

export function isValidPose(pose: PlacementPose, positionRange: number): boolean {
  const absX = Math.abs(pose.scaleX);
  const absY = Math.abs(pose.scaleY);
  if (
    !Number.isFinite(pose.x) ||
    !Number.isFinite(pose.y) ||
    !Number.isFinite(pose.rotationRad) ||
    !Number.isFinite(absX) || !Number.isFinite(absY) ||
    absX < MIN_SOLVER_SCALE ||
    absX > MAX_SOLVER_SCALE ||
    absY < MIN_SOLVER_SCALE ||
    absY > MAX_SOLVER_SCALE
  ) {
    return false;
  }
  const ratio = absX / absY;
  if (ratio < MIN_ASPECT_RATIO || ratio > MAX_ASPECT_RATIO) return false;
  if (pose.x * pose.x + pose.y * pose.y > positionRange * positionRange + 1e-6) return false;
  return true;
}

export function computeCandidateWorldAabb(material: BlackFillMaterial, pose: PlacementPose): WorldAabb {
  const cos = Math.cos(pose.rotationRad);
  const sin = Math.sin(pose.rotationRad);
  const a = cos * pose.scaleX;
  const b = sin * pose.scaleX;
  const c = -sin * pose.scaleY;
  const d = cos * pose.scaleY;
  const ob = material.opaqueBox;
  const x0 = a * ob.minX + c * ob.minY + pose.x;
  const y0 = b * ob.minX + d * ob.minY + pose.y;
  const x1 = a * ob.maxX + c * ob.minY + pose.x;
  const y1 = b * ob.maxX + d * ob.minY + pose.y;
  const x2 = a * ob.minX + c * ob.maxY + pose.x;
  const y2 = b * ob.minX + d * ob.maxY + pose.y;
  const x3 = a * ob.maxX + c * ob.maxY + pose.x;
  const y3 = b * ob.maxX + d * ob.maxY + pose.y;
  return {
    minX: Math.min(x0, x1, x2, x3),
    maxX: Math.max(x0, x1, x2, x3),
    minY: Math.min(y0, y1, y2, y3),
    maxY: Math.max(y0, y1, y2, y3)
  };
}

export function aabbsOverlap(a: WorldAabb, b: WorldAabb, margin = 0): boolean {
  return (
    a.minX - margin <= b.maxX &&
    a.maxX + margin >= b.minX &&
    a.minY - margin <= b.maxY &&
    a.maxY + margin >= b.minY
  );
}

export function initSubSafeTrans(maskDumpSafe: Uint8Array, out: Uint8Array): void {
  for (let i = 0; i < maskDumpSafe.length; i += 1) {
    const v = maskDumpSafe[i] === 1 ? 0 : 255;
    const base = i * 5;
    out[base] = v;
    out[base + 1] = v;
    out[base + 2] = v;
    out[base + 3] = v;
    out[base + 4] = v;
  }
}

export function buildFillGrid(
  targetPoly: readonly Vec2[],
  dumpPoly: readonly Vec2[]
): FillGrid | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const pt of targetPoly) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  for (const pt of dumpPoly) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX <= minX || maxY <= minY) {
    return null;
  }

  const span = Math.max(maxX - minX, maxY - minY);
  const step = Math.max(UNIFIED_CONFIG.baseStep, span / UNIFIED_CONFIG.maxGridDim);
  const pad = step * 2;
  const originX = minX - pad;
  const originY = minY - pad;
  const width = Math.max(3, Math.ceil((maxX - minX + pad * 2) / step));
  const height = Math.max(3, Math.ceil((maxY - minY + pad * 2) / step));
  const total = width * height;

  const maskTarget = new Uint8Array(total);
  const maskUnion = new Uint8Array(total);
  const maskDump = new Uint8Array(total);
  const maskSafe = new Uint8Array(total);
  const maskUncovered = new Uint8Array(total);
  const blackTransmittance = new Float32Array(total);
  blackTransmittance.fill(1);
  let targetPixels = 0;
  let safePixels = 0;

  const halfStep = step * 0.5;
  let dumpPixels = 0;
  for (let gy = 0; gy < height; gy += 1) {
    const wy = originY + (gy + 0.5) * step;
    const row = gy * width;
    for (let gx = 0; gx < width; gx += 1) {
      const wx = originX + (gx + 0.5) * step;
      if (!pointInPolygon(wx, wy, targetPoly)) continue;
      const idx = row + gx;
      maskUnion[idx] = 1;
      if (pointInPolygon(wx, wy, dumpPoly)) {
        maskDump[idx] = 1;
        dumpPixels += 1;
        blackTransmittance[idx] = 0;
        if (
          pointInPolygon(wx - halfStep, wy - halfStep, dumpPoly) &&
          pointInPolygon(wx + halfStep, wy - halfStep, dumpPoly) &&
          pointInPolygon(wx - halfStep, wy + halfStep, dumpPoly) &&
          pointInPolygon(wx + halfStep, wy + halfStep, dumpPoly)
        ) {
          maskSafe[idx] = 1;
          safePixels += 1;
        }
      } else {
        maskTarget[idx] = 1;
        maskUncovered[idx] = 1;
        targetPixels += 1;
      }
    }
  }

  if (safePixels === 0 && dumpPixels > 0) {
    maskSafe.set(maskDump);
    safePixels = dumpPixels;
  }

  if (targetPixels === 0 || safePixels === 0) return null;

  const maskDumpSafe = new Uint8Array(maskSafe);
  const subSafeTrans = new Uint8Array(total * 5);
  initSubSafeTrans(maskDumpSafe, subSafeTrans);

  // 1-cell dilation of maskUnion so isPointInsideTarget rejects 98% of out-of-bounds
  // vertices in O(1) without calling pointInPolygon.
  const maskUnionDilated = new Uint8Array(total);
  for (let gy = 0; gy < height; gy += 1) {
    const row = gy * width;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = row + gx;
      if (maskUnion[idx] === 1) {
        maskUnionDilated[idx] = 1;
        continue;
      }
      let touches = false;
      for (let dy = -1; dy <= 1 && !touches; dy += 1) {
        const ny = gy + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = gx + dx;
          if (nx < 0 || nx >= width) continue;
          if (maskUnion[nRow + nx] === 1) {
            touches = true;
            break;
          }
        }
      }
      if (touches) maskUnionDilated[idx] = 1;
    }
  }

  const INF = 1e6;
  const distToOutside = new Float32Array(total);
  const diagStep = step * Math.SQRT2;
  for (let i = 0; i < total; i += 1) {
    distToOutside[i] = maskUnion[i] ? INF : 0;
  }
  for (let gy = 0; gy < height; gy += 1) {
    const row = gy * width;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = row + gx;
      let d = distToOutside[idx];
      if (d === 0) continue;
      if (gx > 0) d = Math.min(d, distToOutside[idx - 1] + step);
      if (gy > 0) {
        d = Math.min(d, distToOutside[idx - width] + step);
        if (gx > 0) d = Math.min(d, distToOutside[idx - width - 1] + diagStep);
        if (gx + 1 < width) d = Math.min(d, distToOutside[idx - width + 1] + diagStep);
      }
      distToOutside[idx] = d;
    }
  }
  for (let gy = height - 1; gy >= 0; gy -= 1) {
    const row = gy * width;
    for (let gx = width - 1; gx >= 0; gx -= 1) {
      const idx = row + gx;
      let d = distToOutside[idx];
      if (d === 0) continue;
      if (gx + 1 < width) d = Math.min(d, distToOutside[idx + 1] + step);
      if (gy + 1 < height) {
        d = Math.min(d, distToOutside[idx + width] + step);
        if (gx > 0) d = Math.min(d, distToOutside[idx + width - 1] + diagStep);
        if (gx + 1 < width) d = Math.min(d, distToOutside[idx + width + 1] + diagStep);
      }
      distToOutside[idx] = d;
    }
  }

  return {
    originX,
    originY,
    step,
    invStep: 1 / step,
    width,
    height,
    maskTarget,
    maskUnion,
    maskUnionDilated,
    maskDump,
    maskDumpSafe,
    maskSafe,
    subSafeTrans,
    maskUncovered,
    blackTransmittance,
    distToOutside,
    targetPixels,
    safePixels,
    targetPoly,
    targetEdgeBboxes: buildEdgeBboxes(targetPoly)
  };
}

export function compareBlackAreaFillCandidates(
  a: { coveredRatio: number; bestLayerCount: number; visibleGaps?: number },
  b: { coveredRatio: number; bestLayerCount: number; visibleGaps?: number },
  targetCoverage: number
): number {
  const aHas = a.bestLayerCount > 0;
  const bHas = b.bestLayerCount > 0;
  if (aHas !== bHas) return aHas ? -1 : 1;
  if (!aHas && !bHas) return 0;

  const requireExactFull = targetCoverage >= 0.9995;
  const aReached = requireExactFull ? a.coveredRatio >= 1 - 1e-6 : a.coveredRatio >= targetCoverage - 0.0005;
  const bReached = requireExactFull ? b.coveredRatio >= 1 - 1e-6 : b.coveredRatio >= targetCoverage - 0.0005;
  if (aReached !== bReached) return aReached ? -1 : 1;

  if (!requireExactFull && (aReached || Math.abs(a.coveredRatio - b.coveredRatio) <= 0.002)) {
    const gapDiff = (a.visibleGaps ?? 0) - (b.visibleGaps ?? 0);
    if (gapDiff) return gapDiff;
  }
  const tieBand = requireExactFull ? 0 : 0.002;
  if ((aReached && bReached) || Math.abs(a.coveredRatio - b.coveredRatio) <= tieBand) {
    if (a.bestLayerCount !== b.bestLayerCount) {
      return a.bestLayerCount < b.bestLayerCount ? -1 : 1;
    }
    if (a.coveredRatio !== b.coveredRatio) {
      return a.coveredRatio > b.coveredRatio ? -1 : 1;
    }
    return 0;
  }

  return a.coveredRatio > b.coveredRatio ? -1 : 1;
}

export function pointInMask(grid: FillGrid, mask: Uint8Array, wx: number, wy: number): boolean {
  const gx = Math.floor((wx - grid.originX) * grid.invStep);
  const gy = Math.floor((wy - grid.originY) * grid.invStep);
  if (gx < 0 || gx >= grid.width || gy < 0 || gy >= grid.height) return false;
  return mask[gy * grid.width + gx] === 1;
}

export function pointStrictlyInSafeMask(grid: FillGrid, safeMask: Uint8Array, wx: number, wy: number): boolean {
  const pad = grid.step * 0.15;
  return (
    pointInMask(grid, safeMask, wx - pad, wy - pad) &&
    pointInMask(grid, safeMask, wx + pad, wy - pad) &&
    pointInMask(grid, safeMask, wx - pad, wy + pad) &&
    pointInMask(grid, safeMask, wx + pad, wy + pad)
  );
}

export function isPointInsideTarget(grid: FillGrid, wx: number, wy: number): boolean {
  const gx = Math.floor((wx - grid.originX) * grid.invStep);
  const gy = Math.floor((wy - grid.originY) * grid.invStep);
  if (gx < 0 || gx >= grid.width || gy < 0 || gy >= grid.height) return false;
  const idx = gy * grid.width + gx;
  if (grid.maskUnion[idx] === 1) return true;
  if (grid.maskUnionDilated[idx] === 0) return false;
  return pointInPolygon(wx, wy, grid.targetPoly);
}
