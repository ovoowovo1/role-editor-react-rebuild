import type { BlackAreaFillPreviewFrame } from '../../../types/blackAreaFill';
import {
  PIXEL_BLACK,
  PIXEL_NON_BLACK,
  type BlackFillMaterial
} from '../blackAreaFillMaterials';
import {
  isConvexHullStrictlyInsidePolygon,
  transformLocalHull
} from '../pinOutlineGeometry';
import {
  initSubSafeTrans,
  isPointInsideTarget,
  isValidPose,
  pointStrictlyInSafeMask
} from './gridAndGeometry';
import {
  PREVIEW_MAX_DIM,
  SAFE_SUB_TRANS_THRESHOLD,
  SOLID_TRANSMITTANCE_THRESHOLD,
  type FillGrid,
  type PlacedCandidate,
  type PlacementPose,
  type VerifiedStackAudit
} from './types';

/**
 * Evaluates a candidate placement against strict WebGL bilinear zero-spill and zero-color-bleed
 * constraints using the supplied `safeMask` and `scoreMask`.
 * Returns the count of `PIXEL_BLACK` cells hitting `scoreMask`, or `-1` if illegal.
 */
export function evaluatePlacementWithMasks(
  material: BlackFillMaterial,
  pose: PlacementPose,
  grid: FillGrid,
  safeMask: Uint8Array,
  scoreMask: Uint8Array | null,
  positionRange: number,
  minScoreToBeat = 0,
  requirePositiveScore = true,
  blackTransmittance?: Float32Array
): number {
  if (!isValidPose(pose, positionRange)) return -1;

  const cos = Math.cos(pose.rotationRad);
  const sin = Math.sin(pose.rotationRad);
  const a = cos * pose.scaleX;
  const b = sin * pose.scaleX;
  const c = -sin * pose.scaleY;
  const d = cos * pose.scaleY;
  const det = a * d - b * c;
  if (Math.abs(det) <= 1e-12) return -1;

  // Stage 1A: Fast grid pre-reject with exact continuous boundary fallback on opaqueHull vertices.
  const opaqueHull = material.opaqueHull;
  for (let i = 0; i < opaqueHull.length; i += 1) {
    const p = opaqueHull[i];
    const wx = a * p.x + c * p.y + pose.x;
    const wy = b * p.x + d * p.y + pose.y;
    if (!isPointInsideTarget(grid, wx, wy)) return -1;
  }

  // Stage 1B: Strict non-black hull check (vertices + edge midpoints + centroid)
  // across ALL scales using sub-cell interior margin to prevent bilinear color leaks.
  const nonBlackHull = material.nonBlackHull;
  const nbLen = nonBlackHull.length;
  if (nbLen > 0) {
    const ncx = a * material.nonBlackCentroidX + c * material.nonBlackCentroidY + pose.x;
    const ncy = b * material.nonBlackCentroidX + d * material.nonBlackCentroidY + pose.y;
    if (!pointStrictlyInSafeMask(grid, safeMask, ncx, ncy)) return -1;
  }
  for (let i = 0; i < nbLen; i += 1) {
    const p = nonBlackHull[i];
    const wx = a * p.x + c * p.y + pose.x;
    const wy = b * p.x + d * p.y + pose.y;
    if (!pointStrictlyInSafeMask(grid, safeMask, wx, wy)) return -1;
  }
  for (let i = 0; i < nbLen; i += 1) {
    const p = nonBlackHull[i];
    const wx = a * p.x + c * p.y + pose.x;
    const wy = b * p.x + d * p.y + pose.y;
    const pNext = nonBlackHull[(i + 1) % nbLen];
    const wxNext = a * pNext.x + c * pNext.y + pose.x;
    const wyNext = b * pNext.x + d * pNext.y + pose.y;
    const edgeLen = Math.hypot(wxNext - wx, wyNext - wy);
    const samples = Math.max(2, Math.ceil(edgeLen / grid.step));
    for (let s = 1; s < samples; s += 1) {
      const t = s / samples;
      if (!pointStrictlyInSafeMask(grid, safeMask, wx + (wxNext - wx) * t, wy + (wyNext - wy) * t)) {
        return -1;
      }
    }
  }

  // Stage 2: Exact inverse-mapped pixel scan across the world AABB of opaqueBox.
  const ob = material.opaqueBox;
  const x0 = a * ob.minX + c * ob.minY + pose.x;
  const y0 = b * ob.minX + d * ob.minY + pose.y;
  const x1 = a * ob.maxX + c * ob.minY + pose.x;
  const y1 = b * ob.maxX + d * ob.minY + pose.y;
  const x2 = a * ob.minX + c * ob.maxY + pose.x;
  const y2 = b * ob.minX + d * ob.maxY + pose.y;
  const x3 = a * ob.maxX + c * ob.maxY + pose.x;
  const y3 = b * ob.maxX + d * ob.maxY + pose.y;

  const minWx = Math.min(x0, x1, x2, x3);
  const maxWx = Math.max(x0, x1, x2, x3);
  const minWy = Math.min(y0, y1, y2, y3);
  const maxWy = Math.max(y0, y1, y2, y3);

  const clampedGx0 = Math.max(0, Math.floor((minWx - grid.originX) * grid.invStep));
  const clampedGx1 = Math.min(grid.width - 1, Math.floor((maxWx - grid.originX) * grid.invStep));
  const clampedGy0 = Math.max(0, Math.floor((minWy - grid.originY) * grid.invStep));
  const clampedGy1 = Math.min(grid.height - 1, Math.floor((maxWy - grid.originY) * grid.invStep));

  if (minScoreToBeat > 0 && scoreMask) {
    const aabbCells = (clampedGx1 - clampedGx0 + 1) * (clampedGy1 - clampedGy0 + 1);
    const maxPossibleScore = blackTransmittance ? aabbCells * 256 : aabbCells;
    if (maxPossibleScore <= minScoreToBeat) return 0;
  }

  const invDet = 1 / det;
  const matW = material.width;
  const matH = material.height;
  const matOriginX = material.originX;
  const matOriginY = material.originY;
  const classes = material.classes;
  const blackAlpha = material.blackAlpha;
  const maskUnion = grid.maskUnion;
  const gridW = grid.width;
  const step = grid.step;

  let newBlack = 0;

  for (let gy = clampedGy0; gy <= clampedGy1; gy += 1) {
    const wy = grid.originY + (gy + 0.5) * step;
    const dy = wy - pose.y;
    const row = gy * gridW;
    for (let gx = clampedGx0; gx <= clampedGx1; gx += 1) {
      const wx = grid.originX + (gx + 0.5) * step;
      const dx = wx - pose.x;
      const lx = (d * dx - c * dy) * invDet;
      const ly = (-b * dx + a * dy) * invDet;
      const px = Math.floor(lx - matOriginX);
      const py = Math.floor(ly - matOriginY);
      if (px < 0 || px >= matW || py < 0 || py >= matH) continue;

      const pIdx = py * matW + px;
      const cls = classes[pIdx];
      if (cls === 0) continue;

      const cellIdx = row + gx;
      if (maskUnion[cellIdx] === 0) return -1;
      if (cls === PIXEL_NON_BLACK) {
        if (safeMask[cellIdx] === 0) return -1;
      } else if (scoreMask && scoreMask[cellIdx] === 1) {
        if (blackTransmittance) {
          const ba = blackAlpha[pIdx];
          if (ba > 0) {
            const oldT = blackTransmittance[cellIdx];
            const newT = oldT * (1 - ba / 255);
            if (newT <= SOLID_TRANSMITTANCE_THRESHOLD) {
              newBlack += 256;
            } else if (ba >= 64 && newT < oldT) {
              newBlack += Math.round((1 - newT) * 180);
            }
          }
        } else if (cls === PIXEL_BLACK) {
          newBlack += 1;
        }
      }
    }
  }

  // Sub-cell edge safety for tiny scales.
  if (Math.min(Math.abs(pose.scaleX), Math.abs(pose.scaleY)) < step) {
    for (let i = 0; i < opaqueHull.length; i += 1) {
      const p0 = opaqueHull[i];
      const p1 = opaqueHull[(i + 1) % opaqueHull.length];
      const mx = (p0.x + p1.x) * 0.5;
      const my = (p0.y + p1.y) * 0.5;
      if (!isPointInsideTarget(grid, a * mx + c * my + pose.x, b * mx + d * my + pose.y)) {
        return -1;
      }
    }
    for (let i = 0; i < nonBlackHull.length; i += 1) {
      const p0 = nonBlackHull[i];
      const p1 = nonBlackHull[(i + 1) % nonBlackHull.length];
      const mx = (p0.x + p1.x) * 0.5;
      const my = (p0.y + p1.y) * 0.5;
      if (!pointStrictlyInSafeMask(grid, safeMask, a * mx + c * my + pose.x, b * mx + d * my + pose.y)) {
        return -1;
      }
    }
  }

  if (requirePositiveScore && scoreMask && newBlack <= 0) return 0;

  // Stage 3: Exact continuous blue polygon containment check (scale-proportional rounding margin;
  // WebGL bilinear safety is enforced by OPAQUE_BILINEAR_PAD = 0.55 native pixels on opaqueHull).
  const stage3Margin = Math.min(
    0.04,
    Math.max(0.004, Math.max(Math.abs(pose.scaleX), Math.abs(pose.scaleY)) * 0.06)
  );
  const worldOpaqueHull = transformLocalHull(
    opaqueHull,
    pose.x,
    pose.y,
    cos,
    sin,
    pose.scaleX,
    pose.scaleY,
    stage3Margin
  );
  if (!isConvexHullStrictlyInsidePolygon(worldOpaqueHull, grid.targetPoly, grid.targetEdgeBboxes)) {
    return -1;
  }

  return newBlack;
}

export function paintCandidateBlackIntoMask(
  material: BlackFillMaterial,
  pose: PlacementPose,
  grid: FillGrid,
  safeMask: Uint8Array,
  uncoveredMask?: Uint8Array,
  blackTransmittance?: Float32Array,
  subSafeTrans?: Uint8Array
): number {
  const cos = Math.cos(pose.rotationRad);
  const sin = Math.sin(pose.rotationRad);
  const a = cos * pose.scaleX;
  const b = sin * pose.scaleX;
  const c = -sin * pose.scaleY;
  const d = cos * pose.scaleY;
  const det = a * d - b * c;
  if (Math.abs(det) <= 1e-12) return 0;

  const ob = material.opaqueBox;
  const x0 = a * ob.minX + c * ob.minY + pose.x;
  const y0 = b * ob.minX + d * ob.minY + pose.y;
  const x1 = a * ob.maxX + c * ob.minY + pose.x;
  const y1 = b * ob.maxX + d * ob.minY + pose.y;
  const x2 = a * ob.minX + c * ob.maxY + pose.x;
  const y2 = b * ob.minX + d * ob.maxY + pose.y;
  const x3 = a * ob.maxX + c * ob.maxY + pose.x;
  const y3 = b * ob.maxX + d * ob.maxY + pose.y;

  const clampedGx0 = Math.max(0, Math.floor((Math.min(x0, x1, x2, x3) - grid.originX) * grid.invStep));
  const clampedGx1 = Math.min(grid.width - 1, Math.floor((Math.max(x0, x1, x2, x3) - grid.originX) * grid.invStep));
  const clampedGy0 = Math.max(0, Math.floor((Math.min(y0, y1, y2, y3) - grid.originY) * grid.invStep));
  const clampedGy1 = Math.min(grid.height - 1, Math.floor((Math.max(y0, y1, y2, y3) - grid.originY) * grid.invStep));

  const invDet = 1 / det;
  const matW = material.width;
  const matH = material.height;
  const matOriginX = material.originX;
  const matOriginY = material.originY;
  const classes = material.classes;
  const blackAlpha = material.blackAlpha;
  const bilinearSafeBlack = material.bilinearSafeBlack;
  const gridW = grid.width;
  const step = grid.step;
  const cornerOff = step * 0.35;
  const dlxX = d * invDet * cornerOff;
  const dlxY = -c * invDet * cornerOff;
  const dlyX = -b * invDet * cornerOff;
  const dlyY = a * invDet * cornerOff;

  const sampleBilinearBlackAlpha = (cx: number, cy: number): number => {
    const bx = cx - matOriginX - 0.5;
    const by = cy - matOriginY - 0.5;
    const tx0 = Math.floor(bx);
    const ty0 = Math.floor(by);
    if (tx0 < -1 || tx0 >= matW || ty0 < -1 || ty0 >= matH) return 0;
    if (tx0 >= 0 && tx0 < matW && ty0 >= 0 && ty0 < matH && bilinearSafeBlack[ty0 * matW + tx0] === 1) {
      return 255;
    }
    const fx = bx - tx0;
    const fy = by - ty0;
    const row0 = ty0 * matW;
    const row1 = row0 + matW;
    const a00 = tx0 >= 0 && ty0 >= 0 ? blackAlpha[row0 + tx0] : 0;
    const a10 = tx0 + 1 < matW && ty0 >= 0 ? blackAlpha[row0 + tx0 + 1] : 0;
    const a01 = tx0 >= 0 && ty0 + 1 < matH ? blackAlpha[row1 + tx0] : 0;
    const a11 = tx0 + 1 < matW && ty0 + 1 < matH ? blackAlpha[row1 + tx0 + 1] : 0;
    if ((a00 | a10 | a01 | a11) === 0) return 0;
    return a00 * (1 - fx) * (1 - fy) + a10 * fx * (1 - fy) + a01 * (1 - fx) * fy + a11 * fx * fy;
  };

  let covered = 0;
  for (let gy = clampedGy0; gy <= clampedGy1; gy += 1) {
    const wy = grid.originY + (gy + 0.5) * step;
    const dy = wy - pose.y;
    const row = gy * gridW;
    for (let gx = clampedGx0; gx <= clampedGx1; gx += 1) {
      const wx = grid.originX + (gx + 0.5) * step;
      const dx = wx - pose.x;
      const lx = (d * dx - c * dy) * invDet;
      const ly = (-b * dx + a * dy) * invDet;
      const px = Math.floor(lx - matOriginX);
      const py = Math.floor(ly - matOriginY);
      const cellIdx = row + gx;
      const inBounds = px >= 0 && px < matW && py >= 0 && py < matH;

      let isSolidBlack = false;
      let isCoveredNow = false;
      if (inBounds) {
        const pIdx = py * matW + px;
        isSolidBlack = classes[pIdx] === PIXEL_BLACK;
        isCoveredNow = isSolidBlack;
        if (blackTransmittance) {
          const ba = blackAlpha[pIdx];
          if (ba > 0) {
            const nextT = blackTransmittance[cellIdx] * (1 - ba / 255);
            blackTransmittance[cellIdx] = nextT;
            if (nextT <= SOLID_TRANSMITTANCE_THRESHOLD) {
              isCoveredNow = true;
            }
          }
        }
      }

      if (safeMask[cellIdx] === 0) {
        if (subSafeTrans) {
          const base = cellIdx * 5;
          let allSafe = true;
          if (subSafeTrans[base] > SAFE_SUB_TRANS_THRESHOLD) {
            const sba = sampleBilinearBlackAlpha(lx, ly);
            if (sba > 0) subSafeTrans[base] = Math.ceil(subSafeTrans[base] * (1 - sba / 255));
            if (subSafeTrans[base] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
          }
          if (subSafeTrans[base + 1] > SAFE_SUB_TRANS_THRESHOLD) {
            const sba = sampleBilinearBlackAlpha(lx - dlxX - dlxY, ly - dlyX - dlyY);
            if (sba > 0) subSafeTrans[base + 1] = Math.ceil(subSafeTrans[base + 1] * (1 - sba / 255));
            if (subSafeTrans[base + 1] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
          }
          if (subSafeTrans[base + 2] > SAFE_SUB_TRANS_THRESHOLD) {
            const sba = sampleBilinearBlackAlpha(lx + dlxX - dlxY, ly + dlyX - dlyY);
            if (sba > 0) subSafeTrans[base + 2] = Math.ceil(subSafeTrans[base + 2] * (1 - sba / 255));
            if (subSafeTrans[base + 2] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
          }
          if (subSafeTrans[base + 3] > SAFE_SUB_TRANS_THRESHOLD) {
            const sba = sampleBilinearBlackAlpha(lx - dlxX + dlxY, ly - dlyX + dlyY);
            if (sba > 0) subSafeTrans[base + 3] = Math.ceil(subSafeTrans[base + 3] * (1 - sba / 255));
            if (subSafeTrans[base + 3] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
          }
          if (subSafeTrans[base + 4] > SAFE_SUB_TRANS_THRESHOLD) {
            const sba = sampleBilinearBlackAlpha(lx + dlxX + dlxY, ly + dlyX + dlyY);
            if (sba > 0) subSafeTrans[base + 4] = Math.ceil(subSafeTrans[base + 4] * (1 - sba / 255));
            if (subSafeTrans[base + 4] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
          }
          if (allSafe) {
            safeMask[cellIdx] = 1;
          }
        } else if (isSolidBlack) {
          safeMask[cellIdx] = 1;
        }
      }
      if (isCoveredNow && uncoveredMask && uncoveredMask[cellIdx] === 1) {
        uncoveredMask[cellIdx] = 0;
        covered += 1;
      }
    }
  }
  return covered;
}

export function applyWinnerToGrid(material: BlackFillMaterial, pose: PlacementPose, grid: FillGrid): number {
  const beforeSafe = grid.safePixels;
  const cos = Math.cos(pose.rotationRad);
  const sin = Math.sin(pose.rotationRad);
  const a = cos * pose.scaleX;
  const b = sin * pose.scaleX;
  const c = -sin * pose.scaleY;
  const d = cos * pose.scaleY;
  const det = a * d - b * c;
  if (Math.abs(det) <= 1e-12) return 0;

  const ob = material.opaqueBox;
  const x0 = a * ob.minX + c * ob.minY + pose.x;
  const y0 = b * ob.minX + d * ob.minY + pose.y;
  const x1 = a * ob.maxX + c * ob.minY + pose.x;
  const y1 = b * ob.maxX + d * ob.minY + pose.y;
  const x2 = a * ob.minX + c * ob.maxY + pose.x;
  const y2 = b * ob.minX + d * ob.maxY + pose.y;
  const x3 = a * ob.maxX + c * ob.maxY + pose.x;
  const y3 = b * ob.maxX + d * ob.maxY + pose.y;

  const clampedGx0 = Math.max(0, Math.floor((Math.min(x0, x1, x2, x3) - grid.originX) * grid.invStep));
  const clampedGx1 = Math.min(grid.width - 1, Math.floor((Math.max(x0, x1, x2, x3) - grid.originX) * grid.invStep));
  const clampedGy0 = Math.max(0, Math.floor((Math.min(y0, y1, y2, y3) - grid.originY) * grid.invStep));
  const clampedGy1 = Math.min(grid.height - 1, Math.floor((Math.max(y0, y1, y2, y3) - grid.originY) * grid.invStep));

  const invDet = 1 / det;
  const matW = material.width;
  const matH = material.height;
  const matOriginX = material.originX;
  const matOriginY = material.originY;
  const classes = material.classes;
  const blackAlpha = material.blackAlpha;
  const bilinearSafeBlack = material.bilinearSafeBlack;
  const maskSafe = grid.maskSafe;
  const subSafeTrans = grid.subSafeTrans;
  const maskUncovered = grid.maskUncovered;
  const blackTransmittance = grid.blackTransmittance;
  const gridW = grid.width;
  const step = grid.step;
  const cornerOff = step * 0.35;
  const dlxX = d * invDet * cornerOff;
  const dlxY = -c * invDet * cornerOff;
  const dlyX = -b * invDet * cornerOff;
  const dlyY = a * invDet * cornerOff;

  const sampleBilinearBlackAlpha = (cx: number, cy: number): number => {
    const bx = cx - matOriginX - 0.5;
    const by = cy - matOriginY - 0.5;
    const tx0 = Math.floor(bx);
    const ty0 = Math.floor(by);
    if (tx0 < -1 || tx0 >= matW || ty0 < -1 || ty0 >= matH) return 0;
    if (tx0 >= 0 && tx0 < matW && ty0 >= 0 && ty0 < matH && bilinearSafeBlack[ty0 * matW + tx0] === 1) {
      return 255;
    }
    const fx = bx - tx0;
    const fy = by - ty0;
    const row0 = ty0 * matW;
    const row1 = row0 + matW;
    const a00 = tx0 >= 0 && ty0 >= 0 ? blackAlpha[row0 + tx0] : 0;
    const a10 = tx0 + 1 < matW && ty0 >= 0 ? blackAlpha[row0 + tx0 + 1] : 0;
    const a01 = tx0 >= 0 && ty0 + 1 < matH ? blackAlpha[row1 + tx0] : 0;
    const a11 = tx0 + 1 < matW && ty0 + 1 < matH ? blackAlpha[row1 + tx0 + 1] : 0;
    if ((a00 | a10 | a01 | a11) === 0) return 0;
    return a00 * (1 - fx) * (1 - fy) + a10 * fx * (1 - fy) + a01 * (1 - fx) * fy + a11 * fx * fy;
  };

  let covered = 0;
  let addedSafe = 0;
  for (let gy = clampedGy0; gy <= clampedGy1; gy += 1) {
    const wy = grid.originY + (gy + 0.5) * step;
    const dy = wy - pose.y;
    const row = gy * gridW;
    for (let gx = clampedGx0; gx <= clampedGx1; gx += 1) {
      const wx = grid.originX + (gx + 0.5) * step;
      const dx = wx - pose.x;
      const lx = (d * dx - c * dy) * invDet;
      const ly = (-b * dx + a * dy) * invDet;
      const px = Math.floor(lx - matOriginX);
      const py = Math.floor(ly - matOriginY);
      const cellIdx = row + gx;

      if (maskSafe[cellIdx] === 0) {
        const base = cellIdx * 5;
        let allSafe = true;
        if (subSafeTrans[base] > SAFE_SUB_TRANS_THRESHOLD) {
          const sba = sampleBilinearBlackAlpha(lx, ly);
          if (sba > 0) subSafeTrans[base] = Math.ceil(subSafeTrans[base] * (1 - sba / 255));
          if (subSafeTrans[base] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
        }
        if (subSafeTrans[base + 1] > SAFE_SUB_TRANS_THRESHOLD) {
          const sba = sampleBilinearBlackAlpha(lx - dlxX - dlxY, ly - dlyX - dlyY);
          if (sba > 0) subSafeTrans[base + 1] = Math.ceil(subSafeTrans[base + 1] * (1 - sba / 255));
          if (subSafeTrans[base + 1] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
        }
        if (subSafeTrans[base + 2] > SAFE_SUB_TRANS_THRESHOLD) {
          const sba = sampleBilinearBlackAlpha(lx + dlxX - dlxY, ly + dlyX - dlyY);
          if (sba > 0) subSafeTrans[base + 2] = Math.ceil(subSafeTrans[base + 2] * (1 - sba / 255));
          if (subSafeTrans[base + 2] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
        }
        if (subSafeTrans[base + 3] > SAFE_SUB_TRANS_THRESHOLD) {
          const sba = sampleBilinearBlackAlpha(lx - dlxX + dlxY, ly - dlyX + dlyY);
          if (sba > 0) subSafeTrans[base + 3] = Math.ceil(subSafeTrans[base + 3] * (1 - sba / 255));
          if (subSafeTrans[base + 3] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
        }
        if (subSafeTrans[base + 4] > SAFE_SUB_TRANS_THRESHOLD) {
          const sba = sampleBilinearBlackAlpha(lx + dlxX + dlxY, ly + dlyX + dlyY);
          if (sba > 0) subSafeTrans[base + 4] = Math.ceil(subSafeTrans[base + 4] * (1 - sba / 255));
          if (subSafeTrans[base + 4] > SAFE_SUB_TRANS_THRESHOLD) allSafe = false;
        }
        if (allSafe) {
          maskSafe[cellIdx] = 1;
          addedSafe += 1;
        }
      }

      if (px < 0 || px >= matW || py < 0 || py >= matH) continue;
      const pIdx = py * matW + px;
      const ba = blackAlpha[pIdx];
      if (ba === 0) continue;

      const nextT = blackTransmittance[cellIdx] * (1 - ba / 255);
      blackTransmittance[cellIdx] = nextT;
      const isSolidBlack = classes[pIdx] === PIXEL_BLACK;
      if ((isSolidBlack || nextT <= SOLID_TRANSMITTANCE_THRESHOLD) && maskUncovered[cellIdx] === 1) {
        maskUncovered[cellIdx] = 0;
        covered += 1;
      }
    }
  }
  grid.safePixels = beforeSafe + addedSafe;
  return covered;
}

export function buildSafeMaskPrefix(
  placed: readonly PlacedCandidate[],
  upToIndex: number,
  grid: FillGrid,
  outMask: Uint8Array,
  outTrans?: Float32Array,
  outSubSafe?: Uint8Array
): void {
  const total = grid.width * grid.height;
  const trans = outTrans ?? new Float32Array(total);
  const subSafe = outSubSafe ?? new Uint8Array(total * 5);
  outMask.set(grid.maskDumpSafe);
  for (let i = 0; i < total; i += 1) {
    trans[i] = grid.maskDump[i] === 1 ? 0 : 1;
  }
  initSubSafeTrans(grid.maskDumpSafe, subSafe);
  for (let i = 0; i < upToIndex; i += 1) {
    paintCandidateBlackIntoMask(placed[i].material, placed[i].pose, grid, outMask, undefined, trans, subSafe);
  }
}

/**
 * Strictly verifies that every layer from `startIndex` onward passes the exact
 * WebGL bilinear zero-spill and zero-color-bleed checks against `safeMaskAbove`,
 * and returns the resulting composite black coverage (including stacked pure-black fringe).
 */
export function verifyStackLegalityFrom(
  placed: readonly PlacedCandidate[],
  startIndex: number,
  grid: FillGrid,
  positionRange: number
): VerifiedStackAudit {
  const total = grid.width * grid.height;
  const safeMask = new Uint8Array(total);
  const trans = new Float32Array(total);
  const subSafe = new Uint8Array(total * 5);
  const start = Math.max(0, startIndex);
  buildSafeMaskPrefix(placed, start, grid, safeMask, trans, subSafe);

  for (let i = start; i < placed.length; i += 1) {
    const entry = placed[i];
    const legal = evaluatePlacementWithMasks(
      entry.material,
      entry.pose,
      grid,
      safeMask,
      null,
      positionRange,
      0,
      false
    );
    if (legal < 0) {
      return {
        legal: false,
        coveredPixels: 0,
        outsideSpillPixels: 1,
        nonBlackLeakPixels: 1,
        composite: new Uint8Array(0)
      };
    }
    paintCandidateBlackIntoMask(entry.material, entry.pose, grid, safeMask, undefined, trans, subSafe);
  }

  let coveredPixels = 0;
  const composite = new Uint8Array(total);
  const maskTarget = grid.maskTarget;
  for (let i = 0; i < total; i += 1) {
    if (maskTarget[i] === 1 && (safeMask[i] === 1 || trans[i] <= SOLID_TRANSMITTANCE_THRESHOLD)) {
      composite[i] = PIXEL_BLACK;
      coveredPixels += 1;
    }
  }

  return {
    legal: true,
    coveredPixels,
    outsideSpillPixels: 0,
    nonBlackLeakPixels: 0,
    composite
  };
}

export function buildPreviewFrame(grid: FillGrid, coveredMask: Uint8Array): BlackAreaFillPreviewFrame {
  const scale = Math.min(1, PREVIEW_MAX_DIM / Math.max(grid.width, grid.height));
  const pw = Math.max(1, Math.round(grid.width * scale));
  const ph = Math.max(1, Math.round(grid.height * scale));
  const cells = new Uint8Array(pw * ph);

  const gw = grid.width;
  const gh = grid.height;
  const maskUnion = grid.maskUnion;
  const maskTarget = grid.maskTarget;
  const maskDump = grid.maskDump;

  for (let py = 0; py < ph; py += 1) {
    const gy = Math.min(gh - 1, Math.floor(((py + 0.5) / ph) * gh));
    const gRow = gy * gw;
    const pRow = py * pw;
    for (let px = 0; px < pw; px += 1) {
      const gx = Math.min(gw - 1, Math.floor(((px + 0.5) / pw) * gw));
      const idx = gRow + gx;
      if (maskUnion[idx] === 0) {
        cells[pRow + px] = 0;
        continue;
      }

      const isBlueEdge =
        gx === 0 ||
        gx === gw - 1 ||
        gy === 0 ||
        gy === gh - 1 ||
        maskUnion[idx - 1] === 0 ||
        maskUnion[idx + 1] === 0 ||
        maskUnion[idx - gw] === 0 ||
        maskUnion[idx + gw] === 0;
      if (isBlueEdge) {
        cells[pRow + px] = 4;
        continue;
      }

      if (maskDump[idx] === 1) {
        const isOrangeEdge =
          maskDump[idx - 1] === 0 ||
          maskDump[idx + 1] === 0 ||
          maskDump[idx - gw] === 0 ||
          maskDump[idx + gw] === 0;
        cells[pRow + px] = isOrangeEdge ? 5 : 3;
        continue;
      }

      if (maskTarget[idx] === 1) {
        cells[pRow + px] = coveredMask[idx] ? 2 : 1;
      }
    }
  }

  return { width: pw, height: ph, cells };
}
