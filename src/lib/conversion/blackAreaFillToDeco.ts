import {
  DEFAULT_POSITION_RANGE,
  MAX_POSITION_RANGE,
  ORIGINAL_DECO_MAX_SCALE,
  ORIGINAL_DECO_MIN_SCALE
} from '../../constants/editor';
import type {
  BlackAreaFillDraft,
  BlackAreaFillOptions,
  BlackAreaFillPhase,
  BlackAreaFillPreviewFrame,
  BlackAreaFillStrategyId
} from '../../types/blackAreaFill';
import type { DecorationLayer, PartOption } from '../../types/role';
import { clamp, createId, round } from '../math';
import { validateDumpInsideTarget } from './blackAreaFillGeometry';
import {
  analyzeBlackFillMaterials,
  PIXEL_BLACK,
  PIXEL_NON_BLACK,
  SOLID_BLACK_ALPHA_THRESHOLD,
  type BlackFillMaterial,
  type DecodedAtlasRgba
} from './blackAreaFillMaterials';
import {
  buildEdgeBboxes,
  isConvexHullStrictlyInsidePolygon,
  pointInPolygon,
  transformLocalHull,
  type EdgeBbox,
  type Vec2
} from './pinOutlineGeometry';

const MIN_SOLVER_SCALE = Math.max(ORIGINAL_DECO_MIN_SCALE, 0.002);
const MAX_SOLVER_SCALE = ORIGINAL_DECO_MAX_SCALE;
const MIN_ASPECT_RATIO = 0.2;
const MAX_ASPECT_RATIO = 5.0;
const INTERNAL_MAX_LAYERS = 2000;
const PREVIEW_MAX_DIM = 240;
const HEARTBEAT_INTERVAL_MS = 300;
const SOLID_TRANSMITTANCE_THRESHOLD = (255 - SOLID_BLACK_ALPHA_THRESHOLD) / 255;

const UNIFIED_CONFIG = {
  baseStep: 0.25,
  maxGridDim: 180,
  candidateSeeds: 9,
  refineTopK: 3,
  maxPoolSize: 12,
  angleOffsets: [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as readonly number[]
} as const;

export interface BlackAreaFillWarning {
  key: string;
  params?: Record<string, string | number>;
}

export interface BlackAreaFillProgress {
  strategy: BlackAreaFillStrategyId;
  phase: BlackAreaFillPhase;
  layerCount: number;
  phase1LayerCount: number | null;
  phase1Saturated: boolean;
  bestLayerCount: number;
  coveredRatio: number;
  targetCoverage: number;
  outsideSpillPixels: number;
  nonBlackLeakPixels: number;
  elapsedMs: number;
  trials: number;
  lastImprovementMs: number;
  decorations?: DecorationLayer[];
  preview?: BlackAreaFillPreviewFrame;
}

export interface BlackAreaFillResult {
  strategy: BlackAreaFillStrategyId;
  /** Ordered top-to-bottom (`decorations[0]` is topmost layer). */
  decorations: DecorationLayer[];
  coveredRatio: number;
  targetPixels: number;
  coveredPixels: number;
  outsideSpillPixels: number;
  nonBlackLeakPixels: number;
  phase1LayerCount: number;
  phase1Saturated: boolean;
  trials: number;
  elapsedMs: number;
  preview: BlackAreaFillPreviewFrame | null;
  cancelled: boolean;
  warnings: BlackAreaFillWarning[];
}

export interface GenerateBlackAreaFillRunOptions extends BlackAreaFillOptions {
  strategy?: BlackAreaFillStrategyId;
  signal?: AbortSignal;
  shouldStopAndApply?: () => boolean;
  shouldSkipToOptimize?: () => boolean;
  onProgress?: (progress: BlackAreaFillProgress) => void;
  /** Yield between layers/trials to keep UI/Worker responsive (default true). */
  asyncYield?: boolean;
  /** Cap Phase 2B search trials (default Infinity for unlimited-time UI runs). */
  maxOptimizeRounds?: number;
  /** Cap Phase 2B search duration in ms (default Infinity for unlimited-time UI runs). */
  maxOptimizeMs?: number;
}

interface FillGrid {
  originX: number;
  originY: number;
  step: number;
  invStep: number;
  width: number;
  height: number;
  maskTarget: Uint8Array;
  maskUnion: Uint8Array;
  maskUnionDilated: Uint8Array;
  maskDump: Uint8Array;
  maskDumpSafe: Uint8Array;
  maskSafe: Uint8Array;
  subSafeTrans: Uint8Array;
  maskUncovered: Uint8Array;
  blackTransmittance: Float32Array;
  distToOutside: Float32Array;
  targetPixels: number;
  safePixels: number;
  targetPoly: readonly Vec2[];
  targetEdgeBboxes: readonly EdgeBbox[];
}

interface PlacementPose {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotationRad: number;
}

interface PlacedCandidate {
  material: BlackFillMaterial;
  pose: PlacementPose;
  newBlack: number;
}

interface FrontierAnchor {
  x: number;
  y: number;
  nx: number;
  ny: number;
  clearance: number;
}

interface WorldAabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface VerifiedStackAudit {
  legal: boolean;
  coveredPixels: number;
  outsideSpillPixels: number;
  nonBlackLeakPixels: number;
  composite: Uint8Array;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizeRotationDegrees(radians: number): number {
  const deg = (radians * 180) / Math.PI;
  return round(((deg % 360) + 360) % 360, 3);
}

function isValidPose(pose: PlacementPose, positionRange: number): boolean {
  const absX = Math.abs(pose.scaleX);
  const absY = Math.abs(pose.scaleY);
  if (
    !Number.isFinite(pose.x) ||
    !Number.isFinite(pose.y) ||
    !Number.isFinite(pose.rotationRad) ||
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

function computeCandidateWorldAabb(material: BlackFillMaterial, pose: PlacementPose): WorldAabb {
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

function aabbsOverlap(a: WorldAabb, b: WorldAabb, margin = 0): boolean {
  return (
    a.minX - margin <= b.maxX &&
    a.maxX + margin >= b.minX &&
    a.minY - margin <= b.maxY &&
    a.maxY + margin >= b.minY
  );
}

const SAFE_SUB_TRANS_THRESHOLD = 10;

function initSubSafeTrans(maskDumpSafe: Uint8Array, out: Uint8Array): void {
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

function buildFillGrid(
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
  a: { coveredRatio: number; bestLayerCount: number },
  b: { coveredRatio: number; bestLayerCount: number },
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

function pointInMask(grid: FillGrid, mask: Uint8Array, wx: number, wy: number): boolean {
  const gx = Math.floor((wx - grid.originX) * grid.invStep);
  const gy = Math.floor((wy - grid.originY) * grid.invStep);
  if (gx < 0 || gx >= grid.width || gy < 0 || gy >= grid.height) return false;
  return mask[gy * grid.width + gx] === 1;
}

function pointStrictlyInSafeMask(grid: FillGrid, safeMask: Uint8Array, wx: number, wy: number): boolean {
  const pad = grid.step * 0.15;
  return (
    pointInMask(grid, safeMask, wx - pad, wy - pad) &&
    pointInMask(grid, safeMask, wx + pad, wy - pad) &&
    pointInMask(grid, safeMask, wx - pad, wy + pad) &&
    pointInMask(grid, safeMask, wx + pad, wy + pad)
  );
}

function isPointInsideTarget(grid: FillGrid, wx: number, wy: number): boolean {
  const gx = Math.floor((wx - grid.originX) * grid.invStep);
  const gy = Math.floor((wy - grid.originY) * grid.invStep);
  if (gx < 0 || gx >= grid.width || gy < 0 || gy >= grid.height) return false;
  const idx = gy * grid.width + gx;
  if (grid.maskUnion[idx] === 1) return true;
  if (grid.maskUnionDilated[idx] === 0) return false;
  return pointInPolygon(wx, wy, grid.targetPoly);
}

/**
 * Evaluates a candidate placement against strict WebGL bilinear zero-spill and zero-color-bleed
 * constraints using the supplied `safeMask` and `scoreMask`.
 * Returns the count of `PIXEL_BLACK` cells hitting `scoreMask`, or `-1` if illegal.
 */
function evaluatePlacementWithMasks(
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

function paintCandidateBlackIntoMask(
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

function applyWinnerToGrid(material: BlackFillMaterial, pose: PlacementPose, grid: FillGrid): number {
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

function buildSafeMaskPrefix(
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
function verifyStackLegalityFrom(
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

function buildPreviewFrame(grid: FillGrid, coveredMask: Uint8Array): BlackAreaFillPreviewFrame {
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

function collectFrontierAnchors(
  grid: FillGrid,
  maxAnchors: number,
  tailMode = false,
  rng?: () => number
): FrontierAnchor[] {
  const { width, height, maskUncovered, maskSafe, distToOutside, originX, originY, step } = grid;
  const frontierIndices: number[] = [];

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      if (maskUncovered[idx] === 0) continue;
      if (
        maskSafe[idx - 1] ||
        maskSafe[idx + 1] ||
        maskSafe[idx - width] ||
        maskSafe[idx + width] ||
        maskSafe[idx - width - 1] ||
        maskSafe[idx - width + 1] ||
        maskSafe[idx + width - 1] ||
        maskSafe[idx + width + 1]
      ) {
        frontierIndices.push(idx);
      }
    }
  }

  if (!frontierIndices.length) return [];

  const picked: number[] = [];
  let bestStart = frontierIndices[0];
  if (rng) {
    bestStart = frontierIndices[Math.floor(rng() * frontierIndices.length)];
  } else if (tailMode) {
    let minClearance = Infinity;
    for (const idx of frontierIndices) {
      if (distToOutside[idx] < minClearance) {
        minClearance = distToOutside[idx];
        bestStart = idx;
      }
    }
  } else {
    let bestStartClearance = -1;
    for (const idx of frontierIndices) {
      if (distToOutside[idx] > bestStartClearance) {
        bestStartClearance = distToOutside[idx];
        bestStart = idx;
      }
    }
  }
  picked.push(bestStart);

  const minDistSq = new Float32Array(frontierIndices.length);
  minDistSq.fill(Infinity);

  while (picked.length < maxAnchors && picked.length < frontierIndices.length) {
    const lastIdx = picked[picked.length - 1];
    const lastX = lastIdx % width;
    const lastY = (lastIdx / width) | 0;
    let farthestPos = -1;
    let farthestScore = -1;

    for (let i = 0; i < frontierIndices.length; i += 1) {
      const idx = frontierIndices[i];
      const gx = idx % width;
      const gy = (idx / width) | 0;
      const dSq = (gx - lastX) * (gx - lastX) + (gy - lastY) * (gy - lastY);
      if (dSq < minDistSq[i]) minDistSq[i] = dSq;
      if (minDistSq[i] > farthestScore) {
        farthestScore = minDistSq[i];
        farthestPos = i;
      }
    }

    if (farthestPos < 0 || farthestScore <= 0) break;
    picked.push(frontierIndices[farthestPos]);
  }

  const anchors: FrontierAnchor[] = [];
  const sampleRadius = Math.max(4, Math.round(4 / step));
  for (const idx of picked) {
    const gx = idx % width;
    const gy = (idx / width) | 0;
    let sx = 0;
    let sy = 0;
    let sc = 0;
    let ux = 0;
    let uy = 0;
    let uc = 0;

    const y0 = Math.max(0, gy - sampleRadius);
    const y1 = Math.min(height - 1, gy + sampleRadius);
    const x0 = Math.max(0, gx - sampleRadius);
    const x1 = Math.min(width - 1, gx + sampleRadius);
    for (let ny = y0; ny <= y1; ny += 1) {
      const r = ny * width;
      for (let nx = x0; nx <= x1; nx += 1) {
        const ci = r + nx;
        if (maskSafe[ci]) {
          sx += nx;
          sy += ny;
          sc += 1;
        } else if (maskUncovered[ci]) {
          ux += nx;
          uy += ny;
          uc += 1;
        }
      }
    }

    let dirX = 1;
    let dirY = 0;
    if (sc > 0 && uc > 0) {
      const vx = ux / uc - sx / sc;
      const vy = uy / uc - sy / sc;
      const len = Math.hypot(vx, vy);
      if (len > 1e-4) {
        dirX = vx / len;
        dirY = vy / len;
      }
    }

    anchors.push({
      x: originX + (gx + 0.5) * step,
      y: originY + (gy + 0.5) * step,
      nx: dirX,
      ny: dirY,
      clearance: Math.max(step, distToOutside[idx])
    });
  }

  return anchors;
}

function makePoseForAnchor(
  material: BlackFillMaterial,
  anchor: FrontierAnchor,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number,
  shiftAlongNormal: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const vLocalX = material.sepDirX * sx;
  const vLocalY = material.sepDirY * sy;
  const baseAngle = Math.atan2(anchor.ny, anchor.nx) - Math.atan2(vLocalY, vLocalX);
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);

  const tx = -anchor.ny;
  const ty = anchor.nx;

  let maxNbProjN = -Infinity;
  let sumNbProjT = 0;
  const nbHull = material.nonBlackHull;
  if (nbHull.length > 0) {
    for (let i = 0; i < nbHull.length; i += 1) {
      const p = nbHull[i];
      const rx = cos * (p.x * sx) - sin * (p.y * sy);
      const ry = sin * (p.x * sx) + cos * (p.y * sy);
      const projN = rx * anchor.nx + ry * anchor.ny;
      if (projN > maxNbProjN) maxNbProjN = projN;
      sumNbProjT += rx * tx + ry * ty;
    }
    const meanNbProjT = sumNbProjT / nbHull.length;
    const offsetN = shiftAlongNormal - maxNbProjN;
    const offsetT = -meanNbProjT;
    return {
      x: anchor.x + anchor.nx * offsetN + tx * offsetT,
      y: anchor.y + anchor.ny * offsetN + ty * offsetT,
      scaleX: sx,
      scaleY: sy,
      rotationRad
    };
  }

  const bcx = cos * (material.blackCentroidX * sx) - sin * (material.blackCentroidY * sy);
  const bcy = sin * (material.blackCentroidX * sx) + cos * (material.blackCentroidY * sy);
  return {
    x: anchor.x + anchor.nx * shiftAlongNormal - bcx,
    y: anchor.y + anchor.ny * shiftAlongNormal - bcy,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

function refineCandidateWithMasks(
  candidate: PlacedCandidate,
  grid: FillGrid,
  safeMask: Uint8Array,
  scoreMask: Uint8Array,
  positionRange: number
): PlacedCandidate {
  const { material } = candidate;
  let bestPose = { ...candidate.pose };
  let bestScore = candidate.newBlack;

  const tryPose = (pose: PlacementPose): boolean => {
    const score = evaluatePlacementWithMasks(
      material,
      pose,
      grid,
      safeMask,
      scoreMask,
      positionRange,
      bestScore,
      true
    );
    if (score > bestScore) {
      bestScore = score;
      bestPose = pose;
      return true;
    }
    return false;
  };

  const scaleMults = [1.75, 1.38, 1.18, 1.08, 1.03];
  const posSteps = [
    Math.max(grid.step * 4, 4.0),
    Math.max(grid.step * 2, 1.5),
    grid.step
  ];
  const rotSteps = [(12 * Math.PI) / 180, (5 * Math.PI) / 180, (2 * Math.PI) / 180];
  const dirs: readonly [number, number][] = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]
  ];

  for (let pass = 0; pass < 3; pass += 1) {
    const dp = posSteps[pass];
    const dr = rotSteps[pass];

    for (const mult of scaleMults) {
      const sxSign = bestPose.scaleX >= 0 ? 1 : -1;
      const sxMag = Math.abs(bestPose.scaleX);
      const syMag = Math.abs(bestPose.scaleY);

      if (tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult, scaleY: syMag * mult })) {
        continue;
      }
      tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult });
      tryPose({ ...bestPose, scaleY: syMag * mult });
    }

    for (const [dx, dy] of dirs) {
      tryPose({ ...bestPose, x: bestPose.x + dx * dp, y: bestPose.y + dy * dp });
    }

    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad + dr });
    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad - dr });

    const grow = pass === 0 ? 1.15 : pass === 1 ? 1.07 : 1.03;
    const sxSign = bestPose.scaleX >= 0 ? 1 : -1;
    tryPose({
      ...bestPose,
      scaleX: sxSign * Math.abs(bestPose.scaleX) * grow,
      scaleY: Math.abs(bestPose.scaleY) * grow
    });
    tryPose({ ...bestPose, scaleX: sxSign * Math.abs(bestPose.scaleX) * grow });
    tryPose({ ...bestPose, scaleY: Math.abs(bestPose.scaleY) * grow });
  }

  return { material, pose: bestPose, newBlack: bestScore };
}

interface WavefrontSearchOptions {
  angleOffsets?: readonly number[];
  aspectSeeds?: readonly number[];
  dominantEdgeAngles?: readonly number[];
  scoreMask?: Uint8Array;
  blockTilingBoost?: boolean;
}

function extractDominantEdgeAngles(poly: readonly Vec2[], maxAngles = 4): number[] {
  const n = poly.length;
  const edges: Array<{ angle: number; len: number }> = [];
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 2) continue;
    let angle = Math.atan2(dy, dx) % Math.PI;
    if (angle < 0) angle += Math.PI;
    edges.push({ angle, len });
  }
  edges.sort((x, y) => y.len - x.len);
  const picked: number[] = [];
  for (const e of edges) {
    if (picked.length >= maxAngles) break;
    const dup = picked.some((prev) => {
      const diff = Math.abs(prev - e.angle);
      return Math.min(diff, Math.PI - diff) < 0.22;
    });
    if (!dup) picked.push(e.angle);
  }
  return picked;
}

/**
 * Aligns a decoration's outer opaqueHull flush `wallMargin` world pixels inside a blue wall
 * along `(outwardX, outwardY)` while centering its black body on `anchor` along the edge tangent.
 */
function makeFlushWallPose(
  material: BlackFillMaterial,
  anchor: FrontierAnchor,
  outwardX: number,
  outwardY: number,
  distToWall: number,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number,
  wallMargin: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const wallAngle = Math.atan2(outwardY, outwardX);
  const refDirX = material.sepLength >= 1.5 ? material.sepDirX : material.blackTipDirX;
  const refDirY = material.sepLength >= 1.5 ? material.sepDirY : material.blackTipDirY;
  const baseAngle = wallAngle - Math.atan2(refDirY * sy, refDirX * sx);
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);
  const tx = -outwardY;
  const ty = outwardX;

  let maxOpaqueProjN = -Infinity;
  const oHull = material.opaqueHull;
  for (let i = 0; i < oHull.length; i += 1) {
    const p = oHull[i];
    const rx = cos * (p.x * sx) - sin * (p.y * sy);
    const ry = sin * (p.x * sx) + cos * (p.y * sy);
    const projN = rx * outwardX + ry * outwardY;
    if (projN > maxOpaqueProjN) maxOpaqueProjN = projN;
  }
  if (!Number.isFinite(maxOpaqueProjN)) maxOpaqueProjN = 0;

  const refPtX = material.sepLength >= 1.5 ? material.blackCentroidX : material.blackTipX;
  const refPtY = material.sepLength >= 1.5 ? material.blackCentroidY : material.blackTipY;
  const bcx = cos * (refPtX * sx) - sin * (refPtY * sy);
  const bcy = sin * (refPtX * sx) + cos * (refPtY * sy);
  const blackProjT = bcx * tx + bcy * ty;

  const offsetN = (distToWall - wallMargin) - maxOpaqueProjN;
  const offsetT = -blackProjT;

  return {
    x: anchor.x + outwardX * offsetN + tx * offsetT,
    y: anchor.y + outwardY * offsetN + ty * offsetT,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

function findBestWavefrontPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number,
  tailMode: boolean,
  rng?: () => number,
  searchOpts?: WavefrontSearchOptions
): PlacedCandidate | null {
  const anchors = collectFrontierAnchors(
    grid,
    UNIFIED_CONFIG.candidateSeeds,
    tailMode,
    rng
  );
  if (!anchors.length) return null;

  const topSeeds: PlacedCandidate[] = [];
  const insertSeed = (cand: PlacedCandidate) => {
    if (cand.newBlack <= 0) return;
    if (topSeeds.length < UNIFIED_CONFIG.refineTopK) {
      topSeeds.push(cand);
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    } else if (cand.newBlack > topSeeds[topSeeds.length - 1].newBlack) {
      topSeeds[topSeeds.length - 1] = cand;
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    }
  };

  const safeRadius = Math.max(grid.step * 2, Math.sqrt(grid.safePixels / Math.PI) * grid.step);
  const safeSpan = safeRadius * 2.1;
  const tuckNear = Math.max(grid.step, 1.0);
  const tuckMid = Math.max(grid.step * 2.5, 3.0);
  const tuckDeep = Math.max(grid.step * 5.0, 6.0);

  const angleJitter = rng ? (rng() - 0.5) * 0.35 : 0;
  const angleOffsets = searchOpts?.angleOffsets ?? UNIFIED_CONFIG.angleOffsets;
  const aspectSeeds = searchOpts?.aspectSeeds ?? (
    tailMode
      ? ([1.0, 2.2, 0.45] as const)
      : ([1.0, 1.75, 0.57] as const)
  );
  const scoreMask = searchOpts?.scoreMask ?? grid.maskUncovered;
  const blockTilingBoost = Boolean(searchOpts?.blockTilingBoost);

  const matOrder = rng
    ? materials.slice().sort(() => rng() - 0.5)
    : materials;

  for (const anchor of anchors) {
    const clearanceSpan = Math.max(grid.step * 2, anchor.clearance * 2.2);
    for (const material of matOrder) {
      const matSpan = Math.max(4, material.opaqueRadius * 2);
      const safeScale = clamp(safeSpan / matSpan, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
      const clearanceScale = clamp(clearanceSpan / matSpan, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
      const rawScales = tailMode
        ? [
            clamp(clearanceScale * 1.2, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(clearanceScale * 0.65, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(clearanceScale * 0.35, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(safeScale * 0.5, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(safeScale * 0.18, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(MIN_SOLVER_SCALE * 2, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
          ]
        : blockTilingBoost
          ? [
              clamp(clearanceScale * 1.55, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 1.6, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.95, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.5, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.24, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
            ]
          : [
              clamp(clearanceScale * 1.4, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(clearanceScale * 0.85, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 1.25, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.72, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.4, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.22, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
            ];

      const scaleFactors: number[] = [];
      for (const s of rawScales) {
        if (!scaleFactors.some((prev) => Math.abs(prev - s) / Math.max(prev, s) < 0.15)) {
          scaleFactors.push(s);
        }
      }

      for (const flipX of [1, -1] as const) {
        for (const baseOffset of angleOffsets) {
          const angleOffset = baseOffset + angleJitter;
          for (const sBase of scaleFactors) {
            if (sBase < MIN_SOLVER_SCALE) continue;
            for (const aspect of aspectSeeds) {
              const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);

              const minToBeat = topSeeds.length >= UNIFIED_CONFIG.refineTopK
                ? topSeeds[topSeeds.length - 1].newBlack
                : 0;

              const pose0 = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, -tuckNear);
              const score0 = evaluatePlacementWithMasks(
                material,
                pose0,
                grid,
                grid.maskSafe,
                scoreMask,
                positionRange,
                minToBeat,
                true
              );
              if (score0 > 0) {
                insertSeed({ material, pose: pose0, newBlack: score0 });
                continue;
              }
              const pose1 = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, -tuckMid);
              const score1 = evaluatePlacementWithMasks(
                material,
                pose1,
                grid,
                grid.maskSafe,
                scoreMask,
                positionRange,
                minToBeat,
                true
              );
              if (score1 > 0) {
                insertSeed({ material, pose: pose1, newBlack: score1 });
                continue;
              }
              if (score0 === 0 || score1 === 0) continue;
              const pose2 = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, -tuckDeep);
              const score2 = evaluatePlacementWithMasks(
                material,
                pose2,
                grid,
                grid.maskSafe,
                scoreMask,
                positionRange,
                minToBeat,
                true
              );
              if (score2 > 0) {
                insertSeed({ material, pose: pose2, newBlack: score2 });
              }
            }
          }
        }
      }
    }
  }

  if (!topSeeds.length) return null;

  let winner: PlacedCandidate | null = null;
  for (const seed of topSeeds) {
    const refined = refineCandidateWithMasks(seed, grid, grid.maskSafe, scoreMask, positionRange);
    if (!winner || refined.newBlack > winner.newBlack) {
      winner = refined;
    }
  }

  return winner && winner.newBlack > 0 ? winner : null;
}

interface NearestEdgeCornerInfo {
  tx: number;
  ty: number;
  enx: number;
  eny: number;
  distToEdge: number;
  hasCorner: boolean;
  bx: number;
  by: number;
}

function findNearestPolygonEdgeAndCorner(
  wx: number,
  wy: number,
  poly: readonly Vec2[]
): NearestEdgeCornerInfo {
  const n = poly.length;
  let bestDistSq = Infinity;
  let bestTx = 1;
  let bestTy = 0;
  let bestEnx = 0;
  let bestEny = 1;

  let closestVertexIdx = -1;
  let closestVertexDistSq = Infinity;

  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];

    const vdx = wx - a.x;
    const vdy = wy - a.y;
    const vDistSq = vdx * vdx + vdy * vdy;
    if (vDistSq < closestVertexDistSq) {
      closestVertexDistSq = vDistSq;
      closestVertexIdx = i;
    }

    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const eLenSq = ex * ex + ey * ey;
    if (eLenSq <= 1e-12) continue;

    const tProj = clamp(((wx - a.x) * ex + (wy - a.y) * ey) / eLenSq, 0, 1);
    const px = a.x + ex * tProj;
    const py = a.y + ey * tProj;
    const dx = wx - px;
    const dy = wy - py;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      const eLen = Math.sqrt(eLenSq);
      bestTx = ex / eLen;
      bestTy = ey / eLen;
      const d = Math.sqrt(dSq);
      if (d > 1e-5) {
        bestEnx = dx / d;
        bestEny = dy / d;
      } else {
        bestEnx = -bestTy;
        bestEny = bestTx;
      }
    }
  }

  let hasCorner = false;
  let bx = bestEnx;
  let by = bestEny;

  if (closestVertexIdx >= 0 && closestVertexDistSq <= 14 * 14 && n >= 3) {
    const prev = poly[(closestVertexIdx - 1 + n) % n];
    const curr = poly[closestVertexIdx];
    const next = poly[(closestVertexIdx + 1) % n];

    const e1x = prev.x - curr.x;
    const e1y = prev.y - curr.y;
    const e2x = next.x - curr.x;
    const e2y = next.y - curr.y;
    const l1 = Math.hypot(e1x, e1y);
    const l2 = Math.hypot(e2x, e2y);
    if (l1 > 1e-5 && l2 > 1e-5) {
      const sumX = e1x / l1 + e2x / l2;
      const sumY = e1y / l1 + e2y / l2;
      const sumLen = Math.hypot(sumX, sumY);
      if (sumLen > 1e-4) {
        bx = sumX / sumLen;
        by = sumY / sumLen;
        // Orient bisector toward the interior query point (wx, wy).
        if (bx * (wx - curr.x) + by * (wy - curr.y) < 0) {
          bx = -bx;
          by = -by;
        }
        hasCorner = true;
      }
    }
  }

  return {
    tx: bestTx,
    ty: bestTy,
    enx: bestEnx,
    eny: bestEny,
    distToEdge: Math.sqrt(bestDistSq),
    hasCorner,
    bx,
    by
  };
}

function refineMicroCandidateWithMasks(
  candidate: PlacedCandidate,
  grid: FillGrid,
  safeMask: Uint8Array,
  scoreMask: Uint8Array,
  positionRange: number,
  blackTransmittance?: Float32Array
): PlacedCandidate {
  const { material } = candidate;
  let bestPose = { ...candidate.pose };
  let bestScore = candidate.newBlack;

  const tryPose = (pose: PlacementPose): boolean => {
    const score = evaluatePlacementWithMasks(
      material,
      pose,
      grid,
      safeMask,
      scoreMask,
      positionRange,
      bestScore,
      true,
      blackTransmittance
    );
    if (score > bestScore) {
      bestScore = score;
      bestPose = pose;
      return true;
    }
    return false;
  };

  const scaleMults = [1.35, 1.15, 1.05, 0.88];
  const posSteps = [Math.max(grid.step, 1.0), 0.3, 0.08];
  const rotSteps = [(6 * Math.PI) / 180, (2 * Math.PI) / 180, (0.5 * Math.PI) / 180];
  const dirs: readonly [number, number][] = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]
  ];

  for (let pass = 0; pass < 3; pass += 1) {
    const dp = posSteps[pass];
    const dr = rotSteps[pass];

    for (const [dx, dy] of dirs) {
      tryPose({ ...bestPose, x: bestPose.x + dx * dp, y: bestPose.y + dy * dp });
    }

    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad + dr });
    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad - dr });

    for (const mult of scaleMults) {
      const sxSign = bestPose.scaleX >= 0 ? 1 : -1;
      const sxMag = Math.abs(bestPose.scaleX);
      const syMag = Math.abs(bestPose.scaleY);
      if (tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult, scaleY: syMag * mult })) {
        continue;
      }
      tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult });
      tryPose({ ...bestPose, scaleY: syMag * mult });
    }
  }

  return { material, pose: bestPose, newBlack: bestScore };
}

interface SafeRidgeSeed {
  x: number;
  y: number;
  rSafe: number;
  nx: number;
  ny: number;
}

function computeSafeInteriorInfo(grid: FillGrid): { seeds: SafeRidgeSeed[]; pcaAngle: number } {
  const { width, height, maskSafe, maskUncovered, originX, originY, step } = grid;
  const total = width * height;
  const INF = 1e6;
  const distToNonSafe = new Float32Array(total);
  const diagStep = step * Math.SQRT2;

  let sumX = 0;
  let sumY = 0;
  let safeCount = 0;
  for (let gy = 0; gy < height; gy += 1) {
    const row = gy * width;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = row + gx;
      if (maskSafe[idx] === 1 && gx > 0 && gx + 1 < width && gy > 0 && gy + 1 < height) {
        distToNonSafe[idx] = INF;
        sumX += gx;
        sumY += gy;
        safeCount += 1;
      } else {
        distToNonSafe[idx] = 0;
      }
    }
  }
  if (safeCount === 0) return { seeds: [], pcaAngle: 0 };

  const meanX = sumX / safeCount;
  const meanY = sumY / safeCount;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      let d = distToNonSafe[idx];
      if (d === 0) continue;
      const dx = gx - meanX;
      const dy = gy - meanY;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
      d = Math.min(d, distToNonSafe[idx - 1] + step);
      d = Math.min(d, distToNonSafe[idx - width] + step);
      d = Math.min(d, distToNonSafe[idx - width - 1] + diagStep);
      d = Math.min(d, distToNonSafe[idx - width + 1] + diagStep);
      distToNonSafe[idx] = d;
    }
  }

  let maxRSafe = 0;
  let maxRIdx = -1;
  for (let gy = height - 2; gy >= 1; gy -= 1) {
    const row = gy * width;
    for (let gx = width - 2; gx >= 1; gx -= 1) {
      const idx = row + gx;
      let d = distToNonSafe[idx];
      if (d === 0) continue;
      d = Math.min(d, distToNonSafe[idx + 1] + step);
      d = Math.min(d, distToNonSafe[idx + width] + step);
      d = Math.min(d, distToNonSafe[idx + width - 1] + diagStep);
      d = Math.min(d, distToNonSafe[idx + width + 1] + diagStep);
      distToNonSafe[idx] = d;
      if (d > maxRSafe) {
        maxRSafe = d;
        maxRIdx = idx;
      }
    }
  }

  if (maxRIdx < 0 || maxRSafe <= 0) return { seeds: [], pcaAngle: 0 };

  const pcaAngle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const minThreshold = Math.max(step * 0.5, maxRSafe * 0.45);
  const ridgeIndices: number[] = [];
  const uncoveredIndices: number[] = [];

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      if (distToNonSafe[idx] >= minThreshold) {
        ridgeIndices.push(idx);
      } else if (maskUncovered[idx] === 1) {
        uncoveredIndices.push(idx);
      }
    }
  }
  if (!ridgeIndices.length || !uncoveredIndices.length) return { seeds: [], pcaAngle };

  // Farthest-point sample up to 4 well-spaced ridge seeds starting at the widest interior point.
  const picked: number[] = [maxRIdx];
  const minDistSq = new Float32Array(ridgeIndices.length);
  minDistSq.fill(Infinity);
  const maxSeeds = 4;

  while (picked.length < maxSeeds && picked.length < ridgeIndices.length) {
    const last = picked[picked.length - 1];
    const lx = last % width;
    const ly = (last / width) | 0;
    let farPos = -1;
    let farScore = -1;
    for (let i = 0; i < ridgeIndices.length; i += 1) {
      const idx = ridgeIndices[i];
      const gx = idx % width;
      const gy = (idx / width) | 0;
      const dSq = (gx - lx) * (gx - lx) + (gy - ly) * (gy - ly);
      if (dSq < minDistSq[i]) minDistSq[i] = dSq;
      if (minDistSq[i] > farScore) {
        farScore = minDistSq[i];
        farPos = i;
      }
    }
    if (farPos < 0 || farScore <= 0) break;
    picked.push(ridgeIndices[farPos]);
  }

  const uncStride = Math.max(1, Math.floor(uncoveredIndices.length / 400));
  const seeds: SafeRidgeSeed[] = [];
  for (const idx of picked) {
    const gx = idx % width;
    const gy = (idx / width) | 0;
    let bestUncDistSq = Infinity;
    let bestUx = gx + 1;
    let bestUy = gy;
    for (let i = 0; i < uncoveredIndices.length; i += uncStride) {
      const uIdx = uncoveredIndices[i];
      const ux = uIdx % width;
      const uy = (uIdx / width) | 0;
      const dSq = (ux - gx) * (ux - gx) + (uy - gy) * (uy - gy);
      if (dSq < bestUncDistSq) {
        bestUncDistSq = dSq;
        bestUx = ux;
        bestUy = uy;
      }
    }
    const vx = bestUx - gx;
    const vy = bestUy - gy;
    const vLen = Math.hypot(vx, vy) || 1;
    seeds.push({
      x: originX + (gx + 0.5) * step,
      y: originY + (gy + 0.5) * step,
      rSafe: Math.max(step, distToNonSafe[idx]),
      nx: vx / vLen,
      ny: vy / vLen
    });
  }

  return { seeds, pcaAngle };
}

function makeSafeCenteredPose(
  material: BlackFillMaterial,
  cx: number,
  cy: number,
  baseAngle: number,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);
  const rnbx = cos * (material.nonBlackCentroidX * sx) - sin * (material.nonBlackCentroidY * sy);
  const rnby = sin * (material.nonBlackCentroidX * sx) + cos * (material.nonBlackCentroidY * sy);
  return {
    x: cx - rnbx,
    y: cy - rnby,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

/**
 * Safe-Interior PCA Ridge Bootstrap:
 * Centers each candidate's `nonBlackCentroid` along the widest interior ridge of `maskSafe`,
 * aligned with `maskSafe`'s PCA principal axis and direction toward `maskUncovered`, with
 * scales dynamically derived from the actual inscribed radius `rSafe` and continuously refined.
 */
function findSafeBootstrapPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate | null {
  const { seeds, pcaAngle } = computeSafeInteriorInfo(grid);
  if (!seeds.length) return null;

  const compactScore = (m: BlackFillMaterial): number => {
    const nbW = Math.max(1, m.nonBlackBox.maxX - m.nonBlackBox.minX);
    const nbH = Math.max(1, m.nonBlackBox.maxY - m.nonBlackBox.minY);
    const nbMin = Math.min(nbW, nbH);
    const blackSpan = Math.max(
      1,
      Math.max(m.blackBox.maxX - m.blackBox.minX, m.blackBox.maxY - m.blackBox.minY)
    );
    return m.blackRatio * (blackSpan / nbMin);
  };
  const ranked = materials.slice().sort((a, b) => compactScore(b) - compactScore(a));
  const poolLimit = Math.min(ranked.length, 5);
  const angleOffsets = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as const;
  const aspects = [1.0, 2.4, 0.42, 4.0, 0.25] as const;

  const searchWithMode = (transmittance?: Float32Array): PlacedCandidate | null => {
    const topSeeds: PlacedCandidate[] = [];
    const insertSeed = (cand: PlacedCandidate) => {
      if (cand.newBlack <= 0) return;
      if (topSeeds.length < 3) {
        topSeeds.push(cand);
        topSeeds.sort((a, b) => b.newBlack - a.newBlack);
      } else if (cand.newBlack > topSeeds[topSeeds.length - 1].newBlack) {
        topSeeds[topSeeds.length - 1] = cand;
        topSeeds.sort((a, b) => b.newBlack - a.newBlack);
      }
    };

    for (const seed of seeds) {
      const dirAngle = Math.atan2(seed.ny, seed.nx);
      const angleDiff = Math.abs((((pcaAngle - dirAngle) % Math.PI) + Math.PI) % Math.PI);
      const baseAngles = Math.min(angleDiff, Math.PI - angleDiff) < 0.18
        ? [pcaAngle]
        : [pcaAngle, dirAngle];
      const shifts = [0, seed.rSafe * 0.45] as const;

      for (let m = 0; m < poolLimit; m += 1) {
        const material = ranked[m];
        const nbW = Math.max(2, material.nonBlackBox.maxX - material.nonBlackBox.minX);
        const nbH = Math.max(2, material.nonBlackBox.maxY - material.nonBlackBox.minY);
        const nbMinHalf = Math.min(nbW, nbH) * 0.5;
        const nbMaxHalf = Math.max(nbW, nbH) * 0.5;
        const rawScales = [
          clamp((seed.rSafe / nbMinHalf) * 1.15, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
          clamp((seed.rSafe / nbMinHalf) * 0.72, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
          clamp((seed.rSafe / nbMaxHalf) * 0.85, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
        ];
        const scaleFactors: number[] = [];
        for (const s of rawScales) {
          if (!scaleFactors.some((prev) => Math.abs(prev - s) / Math.max(prev, s) < 0.15)) {
            scaleFactors.push(s);
          }
        }

        for (const baseAngle of baseAngles) {
          for (const flipX of [1, -1] as const) {
            for (const angleOffset of angleOffsets) {
              for (const sBase of scaleFactors) {
                for (const aspect of aspects) {
                  const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                  const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                  const minToBeat = topSeeds.length >= 3 ? topSeeds[topSeeds.length - 1].newBlack : 0;

                  for (const shift of shifts) {
                    const pose = makeSafeCenteredPose(
                      material,
                      seed.x + seed.nx * shift,
                      seed.y + seed.ny * shift,
                      baseAngle,
                      flipX,
                      angleOffset,
                      sxMag,
                      syMag
                    );
                    const score = evaluatePlacementWithMasks(
                      material,
                      pose,
                      grid,
                      grid.maskSafe,
                      grid.maskUncovered,
                      positionRange,
                      minToBeat,
                      true,
                      transmittance
                    );
                    if (score > 0) {
                      insertSeed({ material, pose, newBlack: score });
                      break;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    if (!topSeeds.length) return null;

    let winner: PlacedCandidate | null = null;
    for (const seed of topSeeds) {
      const refined = transmittance
        ? refineMicroCandidateWithMasks(seed, grid, grid.maskSafe, grid.maskUncovered, positionRange, transmittance)
        : refineCandidateWithMasks(seed, grid, grid.maskSafe, grid.maskUncovered, positionRange);
      if (!winner || refined.newBlack > winner.newBlack) {
        winner = refined;
      }
    }
    return winner && winner.newBlack > 0 ? winner : null;
  };

  return searchWithMode(undefined) ?? searchWithMode(grid.blackTransmittance);
}

/**
 * Stage 1B Edge-Tangent & Acute-Corner Precision Finishing Pass:
 * Uses `makeFlushWallPose` to align `opaqueHull` flush inside the blue wall while
 * centering `blackCentroid` on uncovered border/corner cells, sweeping long walls in
 * 1-2 stretched layers and sealing acute vertices down to `0.008` scale.
 */
function findBestEdgeCornerPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate | null {
  let anchors = collectFrontierAnchors(grid, 8, false);
  if (!anchors.length) {
    const { width, height, maskUncovered, maskSafe, distToOutside, originX, originY, step } = grid;
    const fallback: FrontierAnchor[] = [];
    for (let gy = 2; gy < height - 2 && fallback.length < 6; gy += 1) {
      const row = gy * width;
      for (let gx = 2; gx < width - 2 && fallback.length < 6; gx += 1) {
        const idx = row + gx;
        if (maskUncovered[idx] === 0) continue;
        let nearSafe = false;
        for (let dy = -2; dy <= 2 && !nearSafe; dy += 1) {
          const r = (gy + dy) * width;
          for (let dx = -2; dx <= 2; dx += 1) {
            if (maskSafe[r + gx + dx] === 1) {
              nearSafe = true;
              break;
            }
          }
        }
        if (nearSafe) {
          fallback.push({
            x: originX + (gx + 0.5) * step,
            y: originY + (gy + 0.5) * step,
            nx: 1,
            ny: 0,
            clearance: Math.max(step * 0.5, distToOutside[idx])
          });
        }
      }
    }
    anchors = fallback;
  }
  if (!anchors.length) return null;

  const topSeeds: PlacedCandidate[] = [];
  const insertSeed = (cand: PlacedCandidate) => {
    if (cand.newBlack <= 0) return;
    if (topSeeds.length < 3) {
      topSeeds.push(cand);
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    } else if (cand.newBlack > topSeeds[topSeeds.length - 1].newBlack) {
      topSeeds[topSeeds.length - 1] = cand;
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    }
  };

  const poolLimit = Math.min(materials.length, 4);
  const angleOffsets = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as const;
  const rawBaseScales = [2.2, 1.1, 0.5, 0.2, 0.08];
  const aspects = [1.0, 3.2, 0.31] as const;
  const wallMargins = [0.04] as const;

  for (const anchor of anchors) {
    const edge = findNearestPolygonEdgeAndCorner(anchor.x, anchor.y, grid.targetPoly);
    const directions: Array<{ nx: number; ny: number; dist: number }> = [
      { nx: -edge.enx, ny: -edge.eny, dist: edge.distToEdge }
    ];
    if (edge.hasCorner) {
      directions.push({ nx: -edge.bx, ny: -edge.by, dist: edge.distToEdge });
    }

    for (let m = 0; m < poolLimit; m += 1) {
      const material = materials[m];
      for (const dir of directions) {
        for (const flipX of [1, -1] as const) {
          for (const angleOffset of angleOffsets) {
            for (const sRaw of rawBaseScales) {
              const sBase = clamp(sRaw, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              for (const aspect of aspects) {
                const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                const minToBeat = topSeeds.length >= 3 ? topSeeds[topSeeds.length - 1].newBlack : 0;

                for (const margin of wallMargins) {
                  const pose = makeFlushWallPose(
                    material,
                    anchor,
                    dir.nx,
                    dir.ny,
                    dir.dist,
                    flipX,
                    angleOffset,
                    sxMag,
                    syMag,
                    margin
                  );
                  const score = evaluatePlacementWithMasks(
                    material,
                    pose,
                    grid,
                    grid.maskSafe,
                    grid.maskUncovered,
                    positionRange,
                    minToBeat,
                    true,
                    grid.blackTransmittance
                  );
                  if (score > 0) {
                    insertSeed({ material, pose, newBlack: score });
                    break;
                  }
                  if (score === 0) break;
                }
              }
            }
          }
        }
      }
    }
  }

  if (!topSeeds.length) return null;

  let winner: PlacedCandidate | null = null;
  for (const seed of topSeeds.slice(0, 2)) {
    const refined = refineMicroCandidateWithMasks(
      seed,
      grid,
      grid.maskSafe,
      grid.maskUncovered,
      positionRange,
      grid.blackTransmittance
    );
    if (!winner || refined.newBlack > winner.newBlack) {
      winner = refined;
    }
  }

  return winner && winner.newBlack > 0 ? winner : null;
}

/**
 * Outside-In Step A: pre-plans flush-wall & sharp-corner outer shell candidates
 * strictly inside `targetPoly` (using `maskUnion` as temporary safeMask so they can be
 * unlocked as bottom layers once interior black covers their non-black footprints).
 */
function buildOuterShellCandidates(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate[] {
  const poly = grid.targetPoly;
  const n = poly.length;
  if (n < 3) return [];

  const shellAnchors: Array<{ anchor: FrontierAnchor; nx: number; ny: number; dist: number }> = [];
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const mx = (a.x + b.x) * 0.5;
    const my = (a.y + b.y) * 0.5;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const len = Math.hypot(ex, ey);
    if (len < 3) continue;
    // Try inward normal candidates (pick whichever lands inside targetPoly).
    let inX = -ey / len;
    let inY = ex / len;
    if (!pointInPolygon(mx + inX * 2, my + inY * 2, poly)) {
      inX = -inX;
      inY = -inY;
    }
    const qx = mx + inX * 1.5;
    const qy = my + inY * 1.5;
    if (pointInPolygon(qx, qy, poly)) {
      shellAnchors.push({
        anchor: { x: qx, y: qy, nx: -inX, ny: -inY, clearance: 1.5 },
        nx: -inX,
        ny: -inY,
        dist: 1.5
      });
    }
  }

  // Also sample up to 6 polygon vertices for acute-corner shell candidates.
  for (let i = 0; i < n && shellAnchors.length < 14; i += 1) {
    const curr = poly[i];
    const prev = poly[(i - 1 + n) % n];
    const next = poly[(i + 1) % n];
    const e1x = prev.x - curr.x;
    const e1y = prev.y - curr.y;
    const e2x = next.x - curr.x;
    const e2y = next.y - curr.y;
    const l1 = Math.hypot(e1x, e1y);
    const l2 = Math.hypot(e2x, e2y);
    if (l1 < 2 || l2 < 2) continue;
    const bx = e1x / l1 + e2x / l2;
    const by = e1y / l1 + e2y / l2;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-4) continue;
    let inBx = bx / bLen;
    let inBy = by / bLen;
    if (!pointInPolygon(curr.x + inBx * 2.5, curr.y + inBy * 2.5, poly)) {
      inBx = -inBx;
      inBy = -inBy;
    }
    const qx = curr.x + inBx * 2.5;
    const qy = curr.y + inBy * 2.5;
    if (pointInPolygon(qx, qy, poly)) {
      shellAnchors.push({
        anchor: { x: qx, y: qy, nx: -inBx, ny: -inBy, clearance: 2.0 },
        nx: -inBx,
        ny: -inBy,
        dist: 2.0
      });
    }
  }

  const shell: PlacedCandidate[] = [];
  const coveredShell = new Uint8Array(grid.maskTarget);
  const poolLimit = Math.min(materials.length, 6);
  const scales = [1.4, 0.75, 0.35, 0.14];
  const aspects = [1.0, 2.8, 0.36];
  const angleOffsets = [0, Math.PI * 0.5, -Math.PI * 0.5];

  for (const item of shellAnchors) {
    if (shell.length >= 12) break;
    let best: PlacedCandidate | null = null;
    for (let m = 0; m < poolLimit; m += 1) {
      const material = materials[m];
      for (const flipX of [1, -1] as const) {
        for (const angleOffset of angleOffsets) {
          for (const sBase of scales) {
            for (const aspect of aspects) {
              const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const minToBeat = best ? best.newBlack : 0;
              const pose = makeFlushWallPose(
                material,
                item.anchor,
                item.nx,
                item.ny,
                item.dist,
                flipX,
                angleOffset,
                sxMag,
                syMag,
                0.08
              );
              const score = evaluatePlacementWithMasks(
                material,
                pose,
                grid,
                grid.maskUnion,
                coveredShell,
                positionRange,
                minToBeat,
                true
              );
              if (score > minToBeat) {
                best = { material, pose, newBlack: score };
              }
            }
          }
        }
      }
    }
    if (best) {
      shell.push(best);
      paintCandidateBlackIntoMask(best.material, best.pose, grid, new Uint8Array(grid.width * grid.height), coveredShell);
    }
  }

  return shell;
}

function makeBlackCenteredPose(
  material: BlackFillMaterial,
  wx: number,
  wy: number,
  dirX: number,
  dirY: number,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const targetAngle = Math.atan2(dirY, dirX);
  const baseAngle = targetAngle - Math.atan2(material.blackTipDirY * sy, material.blackTipDirX * sx);
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);
  const rTipX = cos * (material.blackTipX * sx) - sin * (material.blackTipY * sy);
  const rTipY = sin * (material.blackTipX * sx) + cos * (material.blackTipY * sy);
  return {
    x: wx - rTipX,
    y: wy - rTipY,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

/**
 * Stage 1C Exhaustive Single-Cell & Acute-Tip Micro-Sealer:
 * Scans remaining uncovered frontier cells closest to `maskSafe` and tries both
 * ultra-micro flush-wall placements and black-centered cell-targeted placements
 * down to `MIN_SOLVER_SCALE = 0.002` to push coverage all the way to 100%.
 */
function findExhaustiveCellPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number,
  failedCells: Uint8Array,
  prioritizeNearSafe = false
): PlacedCandidate | null {
  const { width, height, maskUncovered, maskSafe, distToOutside, originX, originY, step } = grid;
  const candidates: Array<{ gx: number; gy: number; wx: number; wy: number; nx: number; ny: number; distSafe: number; clearance: number }> = [];

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      if (maskUncovered[idx] === 0 || failedCells[idx] === 1) continue;

      let bestSafeDistSq = Infinity;
      let sx = 0;
      let sy = 0;
      for (let dy = -5; dy <= 5; dy += 1) {
        const ny = gy + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        for (let dx = -5; dx <= 5; dx += 1) {
          const nx = gx + dx;
          if (nx < 0 || nx >= width) continue;
          if (maskSafe[nRow + nx] === 1) {
            const dSq = dx * dx + dy * dy;
            if (dSq < bestSafeDistSq) {
              bestSafeDistSq = dSq;
              sx = nx;
              sy = ny;
            }
          }
        }
      }

      if (!Number.isFinite(bestSafeDistSq)) continue;
      const vx = gx - sx;
      const vy = gy - sy;
      const vLen = Math.hypot(vx, vy) || 1;
      candidates.push({
        gx,
        gy,
        wx: originX + (gx + 0.5) * step,
        wy: originY + (gy + 0.5) * step,
        nx: vx / vLen,
        ny: vy / vLen,
        distSafe: Math.sqrt(bestSafeDistSq) * step,
        clearance: Math.max(0.05, distToOutside[idx])
      });
    }
  }

  if (!candidates.length) return null;

  // Finish already-started border cells first; when still bootstrapping (< 85%), advance from near maskSafe.
  candidates.sort((a, b) => {
    const aStarted = grid.blackTransmittance[a.gy * width + a.gx] < 0.99 ? 0 : 1;
    const bStarted = grid.blackTransmittance[b.gy * width + b.gx] < 0.99 ? 0 : 1;
    if (aStarted !== bStarted) return aStarted - bStarted;
    if (prioritizeNearSafe) {
      return a.distSafe - b.distSafe || b.clearance - a.clearance;
    }
    return b.clearance - a.clearance || a.distSafe - b.distSafe;
  });

  const topSolidSeeds: PlacedCandidate[] = [];
  let bestFringeSeed: PlacedCandidate | null = null;
  const insertSeed = (cand: PlacedCandidate) => {
    if (cand.newBlack <= 0) return;
    if (cand.newBlack >= 256) {
      if (topSolidSeeds.length < 3) {
        topSolidSeeds.push(cand);
        topSolidSeeds.sort((a, b) => b.newBlack - a.newBlack);
      } else if (cand.newBlack > topSolidSeeds[topSolidSeeds.length - 1].newBlack) {
        topSolidSeeds[topSolidSeeds.length - 1] = cand;
        topSolidSeeds.sort((a, b) => b.newBlack - a.newBlack);
      }
    } else if (!bestFringeSeed || cand.newBlack > bestFringeSeed.newBlack) {
      bestFringeSeed = cand;
    }
  };

  const poolLimit = Math.min(materials.length, 3);
  const fineScales = [0.65, 0.25, 0.09, 0.03, 0.008, 0.003];
  const wallAspects = [1.0, 3.0, 0.33] as const;
  const cornerAspects = [1.0, 3.0, 0.33, 4.5, 0.22] as const;
  const wallAngles = [0, Math.PI * 0.5, -Math.PI * 0.5] as const;
  const cornerAngles = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as const;

  let cellsScanned = 0;
  let solidCellsChecked = 0;
  for (const cell of candidates) {
    let cellProducedSeed = false;
    const edge = findNearestPolygonEdgeAndCorner(cell.wx, cell.wy, grid.targetPoly);
    const cellAspects = edge.hasCorner ? cornerAspects : wallAspects;
    const cellAngles = edge.hasCorner ? cornerAngles : wallAngles;
    const anchor: FrontierAnchor = {
      x: cell.wx,
      y: cell.wy,
      nx: cell.nx,
      ny: cell.ny,
      clearance: cell.clearance
    };

    for (let m = 0; m < poolLimit; m += 1) {
      const material = materials[m];
      for (const flipX of [1, -1] as const) {
        for (const angleOffset of cellAngles) {
          for (const sRaw of fineScales) {
            const sBase = clamp(sRaw, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
            for (const aspect of cellAspects) {
              const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const minToBeat = topSolidSeeds.length >= 3 ? topSolidSeeds[topSolidSeeds.length - 1].newBlack : 0;

              // 1) Micro flush-wall placement against nearest wall/corner first.
              const outX = edge.hasCorner ? -edge.bx : -edge.enx;
              const outY = edge.hasCorner ? -edge.by : -edge.eny;
              const poseW = makeFlushWallPose(
                material,
                anchor,
                outX,
                outY,
                edge.distToEdge,
                flipX,
                angleOffset,
                sxMag,
                syMag,
                0.02
              );
              const scoreW = evaluatePlacementWithMasks(
                material,
                poseW,
                grid,
                grid.maskSafe,
                grid.maskUncovered,
                positionRange,
                minToBeat,
                true,
                grid.blackTransmittance
              );
              if (scoreW > 0) {
                cellProducedSeed = true;
                insertSeed({ material, pose: poseW, newBlack: scoreW });
                if (scoreW >= 256) continue;
              }

              // 2) Fallback: cell-centered black placement directly over (wx, wy).
              const poseC = makeBlackCenteredPose(
                material,
                cell.wx,
                cell.wy,
                cell.nx,
                cell.ny,
                flipX,
                angleOffset,
                sxMag,
                syMag
              );
              const scoreC = evaluatePlacementWithMasks(
                material,
                poseC,
                grid,
                grid.maskSafe,
                grid.maskUncovered,
                positionRange,
                minToBeat,
                true,
                grid.blackTransmittance
              );
              if (scoreC > 0) {
                cellProducedSeed = true;
                insertSeed({ material, pose: poseC, newBlack: scoreC });
              }
            }
          }
        }
      }
    }
    cellsScanned += 1;
    // Stop immediately on a strong multi-cell bar (>= 4 solid cells), otherwise inspect up to 3 solid cells.
    if (topSolidSeeds.length > 0 && topSolidSeeds[0].newBlack >= 256 * 4) break;
    if (topSolidSeeds.length > 0) {
      solidCellsChecked += 1;
      if (solidCellsChecked >= 3) break;
    } else if (bestFringeSeed && cellsScanned >= 160) {
      break;
    }
    if (!cellProducedSeed) {
      failedCells[cell.gy * width + cell.gx] = 1;
    }
  }

  const seedsToRefine = topSolidSeeds.length > 0
    ? topSolidSeeds.slice(0, 2)
    : bestFringeSeed
      ? [bestFringeSeed]
      : [];
  if (!seedsToRefine.length) return null;

  let winner: PlacedCandidate | null = null;
  for (const seed of seedsToRefine) {
    const refined = refineMicroCandidateWithMasks(
      seed,
      grid,
      grid.maskSafe,
      grid.maskUncovered,
      positionRange,
      grid.blackTransmittance
    );
    if (!winner || refined.newBlack > winner.newBlack) {
      winner = refined;
    }
  }

  return winner && winner.newBlack > 0 ? winner : null;
}

function computeUniqueContributions(
  placed: readonly PlacedCandidate[],
  grid: FillGrid
): { counts: Int32Array; owner: Int32Array } {
  const total = grid.width * grid.height;
  // -1 = uncovered, >= 0 = unique owner layer index, -2 = covered by 2+ layers
  const owner = new Int32Array(total);
  owner.fill(-1);
  const counts = new Int32Array(placed.length);

  for (let i = 0; i < placed.length; i += 1) {
    const { material, pose } = placed[i];
    const cos = Math.cos(pose.rotationRad);
    const sin = Math.sin(pose.rotationRad);
    const a = cos * pose.scaleX;
    const b = sin * pose.scaleX;
    const c = -sin * pose.scaleY;
    const d = cos * pose.scaleY;
    const det = a * d - b * c;
    if (Math.abs(det) <= 1e-12) continue;

    const ob = material.opaqueBox;
    const x0 = a * ob.minX + c * ob.minY + pose.x;
    const y0 = b * ob.minX + d * ob.minY + pose.y;
    const x1 = a * ob.maxX + c * ob.minY + pose.x;
    const y1 = b * ob.maxX + d * ob.minY + pose.y;
    const x2 = a * ob.minX + c * ob.maxY + pose.x;
    const y2 = b * ob.minX + d * ob.maxY + pose.y;
    const x3 = a * ob.maxX + c * ob.maxY + pose.x;
    const y3 = b * ob.maxX + d * ob.maxY + pose.y;

    const gx0 = Math.max(0, Math.floor((Math.min(x0, x1, x2, x3) - grid.originX) * grid.invStep));
    const gx1 = Math.min(grid.width - 1, Math.floor((Math.max(x0, x1, x2, x3) - grid.originX) * grid.invStep));
    const gy0 = Math.max(0, Math.floor((Math.min(y0, y1, y2, y3) - grid.originY) * grid.invStep));
    const gy1 = Math.min(grid.height - 1, Math.floor((Math.max(y0, y1, y2, y3) - grid.originY) * grid.invStep));

    const invDet = 1 / det;
    const matW = material.width;
    const matH = material.height;
    const matOriginX = material.originX;
    const matOriginY = material.originY;
    const blackAlpha = material.blackAlpha;
    const maskTarget = grid.maskTarget;
    const gridW = grid.width;
    const step = grid.step;

    for (let gy = gy0; gy <= gy1; gy += 1) {
      const wy = grid.originY + (gy + 0.5) * step;
      const dy = wy - pose.y;
      const row = gy * gridW;
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const idx = row + gx;
        if (maskTarget[idx] === 0) continue;
        const wx = grid.originX + (gx + 0.5) * step;
        const dx = wx - pose.x;
        const lx = (d * dx - c * dy) * invDet;
        const ly = (-b * dx + a * dy) * invDet;
        const px = Math.floor(lx - matOriginX);
        const py = Math.floor(ly - matOriginY);
        if (px < 0 || px >= matW || py < 0 || py >= matH) continue;
        if (blackAlpha[py * matW + px] === 0) continue;

        const prev = owner[idx];
        if (prev === -1) {
          owner[idx] = i;
          counts[i] += 1;
        } else if (prev >= 0 && prev !== i) {
          counts[prev] -= 1;
          owner[idx] = -2;
        }
      }
    }
  }

  return { counts, owner };
}

function buildGapMaskForRemoval(
  placed: readonly PlacedCandidate[],
  removedIndices: ReadonlySet<number>,
  grid: FillGrid
): { gapMask: Uint8Array; gapCount: number; gapAabb: WorldAabb; centroidX: number; centroidY: number } {
  const total = grid.width * grid.height;
  const covered = new Uint8Array(total);
  const trans = new Float32Array(total);
  trans.fill(1);
  for (let i = 0; i < placed.length; i += 1) {
    if (removedIndices.has(i)) continue;
    paintCandidateBlackIntoMask(placed[i].material, placed[i].pose, grid, covered, undefined, trans);
  }

  const gapMask = new Uint8Array(total);
  let gapCount = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const gw = grid.width;
  const gh = grid.height;
  const step = grid.step;
  const maskTarget = grid.maskTarget;

  for (let gy = 0; gy < gh; gy += 1) {
    const wy = grid.originY + (gy + 0.5) * step;
    const row = gy * gw;
    for (let gx = 0; gx < gw; gx += 1) {
      const idx = row + gx;
      if (maskTarget[idx] === 1 && covered[idx] === 0 && trans[idx] > SOLID_TRANSMITTANCE_THRESHOLD) {
        gapMask[idx] = 1;
        gapCount += 1;
        const wx = grid.originX + (gx + 0.5) * step;
        sumX += wx;
        sumY += wy;
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
      }
    }
  }

  return {
    gapMask,
    gapCount,
    gapAabb: { minX, minY, maxX, maxY },
    centroidX: gapCount > 0 ? sumX / gapCount : 0,
    centroidY: gapCount > 0 ? sumY / gapCount : 0
  };
}

function findSingleReplacementForGap(
  gapMask: Uint8Array,
  gapCount: number,
  gapAabb: WorldAabb,
  centroidX: number,
  centroidY: number,
  safeMaskAbove: Uint8Array,
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate | null {
  if (gapCount <= 0 || !Number.isFinite(gapAabb.minX)) return null;

  // Estimate direction from safeMaskAbove into the gap centroid.
  const gxC = clamp(Math.floor((centroidX - grid.originX) * grid.invStep), 0, grid.width - 1);
  const gyC = clamp(Math.floor((centroidY - grid.originY) * grid.invStep), 0, grid.height - 1);
  const searchR = Math.max(6, Math.round(12 / grid.step));
  let sx = 0;
  let sy = 0;
  let sc = 0;
  for (let ny = Math.max(0, gyC - searchR); ny <= Math.min(grid.height - 1, gyC + searchR); ny += 1) {
    const r = ny * grid.width;
    for (let nx = Math.max(0, gxC - searchR); nx <= Math.min(grid.width - 1, gxC + searchR); nx += 1) {
      if (safeMaskAbove[r + nx] === 1) {
        sx += grid.originX + (nx + 0.5) * grid.step;
        sy += grid.originY + (ny + 0.5) * grid.step;
        sc += 1;
      }
    }
  }
  let nx = 1;
  let ny = 0;
  if (sc > 0) {
    const vx = centroidX - sx / sc;
    const vy = centroidY - sy / sc;
    const len = Math.hypot(vx, vy);
    if (len > 1e-4) {
      nx = vx / len;
      ny = vy / len;
    }
  }

  const gapSpan = Math.max(grid.step * 4, Math.hypot(gapAabb.maxX - gapAabb.minX, gapAabb.maxY - gapAabb.minY));
  const anchor: FrontierAnchor = {
    x: centroidX,
    y: centroidY,
    nx,
    ny,
    clearance: Math.max(grid.step, grid.distToOutside[gyC * grid.width + gxC])
  };

  let best: PlacedCandidate | null = null;
  const poolLimit = Math.min(materials.length, 6);
  const tuckOffsets = [
    -Math.max(grid.step, 1.0),
    -Math.max(grid.step * 3.0, 3.5)
  ];
  const aspects = [1.0, 1.75, 0.57] as const;

  for (let m = 0; m < poolLimit; m += 1) {
    const material = materials[m];
    const matSpan = Math.max(4, material.opaqueRadius * 2);
    const baseScale = clamp((gapSpan * 1.25) / matSpan, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
    const scales = [
      baseScale,
      clamp(baseScale * 1.45, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
    ];

    for (const flipX of [1, -1] as const) {
      for (const angleOffset of UNIFIED_CONFIG.angleOffsets) {
        for (const s of scales) {
          for (const aspect of aspects) {
            const sxMag = clamp(s * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
            const syMag = clamp(s / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
            const minToBeat = best ? best.newBlack : 0;

            for (const tuck of tuckOffsets) {
              const pose = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, tuck);
              const score = evaluatePlacementWithMasks(
                material,
                pose,
                grid,
                safeMaskAbove,
                gapMask,
                positionRange,
                minToBeat,
                true
              );
              if (score > minToBeat) {
                best = { material, pose, newBlack: score };
                break;
              }
              if (score === 0) break;
            }
          }
        }
      }
    }
  }

  if (!best) return null;
  return refineCandidateWithMasks(best, grid, safeMaskAbove, gapMask, positionRange);
}

function toDecorationLayers(placed: readonly PlacedCandidate[]): DecorationLayer[] {
  return placed.map((entry, index) => ({
    id: createId('black-fill'),
    code: entry.material.option.code,
    assetId: entry.material.option.id,
    name: `${entry.material.option.label} #${index + 1}`,
    x: round(entry.pose.x, 3),
    y: round(entry.pose.y, 3),
    scaleX: round(entry.pose.scaleX, 4),
    scaleY: round(entry.pose.scaleY, 4),
    rotation: normalizeRotationDegrees(entry.pose.rotationRad),
    visible: true,
    opacity: 1
  }));
}

export async function generateBlackAreaFillDecos(
  draft: BlackAreaFillDraft,
  decoOptions: readonly PartOption[],
  atlas: DecodedAtlasRgba,
  options: GenerateBlackAreaFillRunOptions
): Promise<BlackAreaFillResult> {
  const startMs = nowMs();
  const strategy: BlackAreaFillStrategyId = options.strategy ?? 'edge-flush';
  const warnings: BlackAreaFillWarning[] = [];
  const targetCoverage = clamp(
    Number.isFinite(options.targetCoverage) ? options.targetCoverage : 1.0,
    0.5,
    1.0
  );
  const positionRange = options.positionRange && options.positionRange > 0
    ? options.positionRange
    : DEFAULT_POSITION_RANGE;
  const shouldYield = options.asyncYield !== false;
  const maxOptimizeRounds = options.maxOptimizeRounds ?? Infinity;
  const maxOptimizeMs = options.maxOptimizeMs ?? Infinity;

  const isAborted = () => Boolean(options.signal?.aborted);
  const isStopAndApply = () => Boolean(options.shouldStopAndApply?.());
  const isSkipToOptimize = () => Boolean(options.shouldSkipToOptimize?.());

  const emptyResult = (cancelled = false): BlackAreaFillResult => ({
    strategy,
    decorations: [],
    coveredRatio: 0,
    targetPixels: 0,
    coveredPixels: 0,
    outsideSpillPixels: 0,
    nonBlackLeakPixels: 0,
    phase1LayerCount: 0,
    phase1Saturated: false,
    trials: 0,
    elapsedMs: Math.round(nowMs() - startMs),
    preview: null,
    cancelled,
    warnings
  });

  const containment = validateDumpInsideTarget(draft.target, draft.dump, 0.5);
  if (!containment.targetClosed || !containment.dumpClosed) {
    return emptyResult(false);
  }
  if (!containment.isContained) {
    warnings.push({ key: 'extra.blackAreaFill.warning.dumpOutsideTarget' });
    return emptyResult(false);
  }

  const targetPoly = containment.targetPolygon;
  const dumpPoly = validateDumpInsideTarget(draft.dump, draft.dump, 0.5).targetPolygon;
  let polyMaxRadius = 0;
  for (const pt of targetPoly) {
    const r = Math.hypot(pt.x, pt.y);
    if (r > polyMaxRadius) polyMaxRadius = r;
  }
  const effectivePositionRange = Math.min(
    MAX_POSITION_RANGE,
    Math.max(positionRange, Math.ceil(polyMaxRadius + 80))
  );

  const poolSize = strategy === 'wavefront-lns' ? 14 : strategy === 'block-tiling' ? 18 : UNIFIED_CONFIG.maxPoolSize;
  const fullMaterials = analyzeBlackFillMaterials(
    decoOptions,
    atlas,
    options.blackThreshold,
    poolSize
  );
  if (!fullMaterials.length) {
    warnings.push({ key: 'extra.blackAreaFill.warning.noMaterials' });
    return emptyResult(false);
  }

  let materials: BlackFillMaterial[];
  if (strategy === 'block-tiling') {
    const byBlock = [...fullMaterials]
      .sort((a, b) => b.blackCount * b.blackRatio * b.blackRatio - a.blackCount * a.blackRatio * a.blackRatio)
      .slice(0, 4);
    const byRatio = [...fullMaterials]
      .sort((a, b) => b.blackRatio - a.blackRatio)
      .slice(0, 4);
    const seenIds = new Set<string>();
    materials = [];
    for (const item of [...byRatio, ...byBlock]) {
      if (seenIds.has(item.option.id)) continue;
      seenIds.add(item.option.id);
      materials.push(item);
      if (materials.length >= 7) break;
    }
  } else {
    materials = fullMaterials;
  }
  const cornerMaterials = fullMaterials.slice(0, Math.min(12, fullMaterials.length));
  const dominantEdgeAngles = extractDominantEdgeAngles(targetPoly, 4);

  const grid = buildFillGrid(targetPoly, dumpPoly);
  if (!grid) {
    return emptyResult(false);
  }

  let phase1LayerCount: number | null = null;
  let phase1Saturated = false;
  let trials = 0;
  let lastImprovementMs = 0;
  let lastHeartbeatAt = startMs;

  const emitProgress = (
    phase: BlackAreaFillPhase,
    currentStack: readonly PlacedCandidate[],
    bestStack: readonly PlacedCandidate[],
    coveredPixels: number,
    composite: Uint8Array,
    includeVisuals: boolean
  ) => {
    if (!options.onProgress) return;
    const elapsed = Math.round(nowMs() - startMs);
    lastHeartbeatAt = nowMs();
    options.onProgress?.({
      strategy,
      phase,
      layerCount: currentStack.length,
      phase1LayerCount,
      phase1Saturated,
      bestLayerCount: bestStack.length,
      coveredRatio: grid.targetPixels > 0 ? coveredPixels / grid.targetPixels : 0,
      targetCoverage,
      outsideSpillPixels: 0,
      nonBlackLeakPixels: 0,
      elapsedMs: elapsed,
      trials,
      lastImprovementMs,
      ...(includeVisuals
        ? {
            decorations: toDecorationLayers(bestStack),
            preview: buildPreviewFrame(grid, composite)
          }
        : {})
    });
  };

  // =========================================================================
  // PHASE 1: Unlimited-layer cover-first until targetCoverage (100%) or saturation.
  // Stage 1A: Strategy-specific cover; Stage 1B: Flush-wall/corner; Stage 1C: Exhaustive cell sealer.
  // =========================================================================
  const placed: PlacedCandidate[] = [];
  let uncoveredRemaining = grid.targetPixels;
  const coveredOverlay = new Uint8Array(grid.width * grid.height);
  const failedExhaustive = new Uint8Array(grid.width * grid.height);
  let stage: 'main' | 'edge' | 'exhaustive' = 'main';
  let consecutiveNoSolidGain = 0;
  let safePixelsAtStageLeave = grid.safePixels;

  const strategySearchOpts: WavefrontSearchOptions =
    strategy === 'block-tiling'
      ? {
          angleOffsets: [0, 0.5, -0.5, Math.PI * 0.5, -Math.PI * 0.5, Math.PI],
          aspectSeeds: [1.0, 2.5, 0.4],
          dominantEdgeAngles,
          blockTilingBoost: true
        }
      : strategy === 'wavefront-lns'
        ? {
            angleOffsets: [0, 0.45, -0.45, 0.95, -0.95, Math.PI]
          }
        : {
            dominantEdgeAngles
          };

  const pendingShell: PlacedCandidate[] =
    strategy === 'outside-in'
      ? buildOuterShellCandidates(grid, cornerMaterials, effectivePositionRange)
      : [];
  const shellScoreMask = strategy === 'outside-in' ? new Uint8Array(grid.width * grid.height) : null;

  const rebuildShellScoreMask = () => {
    if (!shellScoreMask) return;
    shellScoreMask.set(grid.maskUncovered);
    for (const sh of pendingShell) {
      const { material, pose } = sh;
      const cos = Math.cos(pose.rotationRad);
      const sin = Math.sin(pose.rotationRad);
      const a = cos * pose.scaleX;
      const b = sin * pose.scaleX;
      const c = -sin * pose.scaleY;
      const d = cos * pose.scaleY;
      const det = a * d - b * c;
      if (Math.abs(det) <= 1e-12) continue;
      const aabb = computeCandidateWorldAabb(material, pose);
      const gx0 = Math.max(0, Math.floor((aabb.minX - grid.originX) * grid.invStep));
      const gx1 = Math.min(grid.width - 1, Math.floor((aabb.maxX - grid.originX) * grid.invStep));
      const gy0 = Math.max(0, Math.floor((aabb.minY - grid.originY) * grid.invStep));
      const gy1 = Math.min(grid.height - 1, Math.floor((aabb.maxY - grid.originY) * grid.invStep));
      const invDet = 1 / det;
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const wy = grid.originY + (gy + 0.5) * grid.step;
        const dy = wy - pose.y;
        const row = gy * grid.width;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          const idx = row + gx;
          if (grid.maskSafe[idx] === 1 || grid.maskTarget[idx] === 0) continue;
          const wx = grid.originX + (gx + 0.5) * grid.step;
          const dx = wx - pose.x;
          const px = Math.floor((d * dx - c * dy) * invDet - material.originX);
          const py = Math.floor((-b * dx + a * dy) * invDet - material.originY);
          if (px < 0 || px >= material.width || py < 0 || py >= material.height) continue;
          if (material.classes[py * material.width + px] === PIXEL_NON_BLACK) {
            shellScoreMask[idx] = 1;
          }
        }
      }
    }
  };

  const syncCoveredOverlay = () => {
    const total = grid.width * grid.height;
    for (let i = 0; i < total; i += 1) {
      coveredOverlay[i] = grid.maskTarget[i] === 1 && grid.maskUncovered[i] === 0 ? 1 : 0;
    }
  };

  const edgeSwitchRatio = strategy === 'edge-flush' ? 0.90 : 0.94;

  for (let layer = 0; layer < INTERNAL_MAX_LAYERS; layer += 1) {
    if (isAborted()) {
      return emptyResult(true);
    }
    if (isStopAndApply() || isSkipToOptimize()) {
      break;
    }

    const coveredRatioSoFar = 1 - uncoveredRemaining / grid.targetPixels;
    if (uncoveredRemaining <= 0 || coveredRatioSoFar >= targetCoverage) {
      break;
    }

    // Outside-In: unlock any pre-planned outer shell candidates whose nonBlackHull is now covered by maskSafe!
    if (pendingShell.length > 0 && placed.length > 0) {
      let unlockedAny = false;
      for (let sIdx = pendingShell.length - 1; sIdx >= 0; sIdx -= 1) {
        const cand = pendingShell[sIdx];
        const score = evaluatePlacementWithMasks(
          cand.material,
          cand.pose,
          grid,
          grid.maskSafe,
          grid.maskUncovered,
          effectivePositionRange,
          0,
          true,
          grid.blackTransmittance
        );
        if (score > 0) {
          pendingShell.splice(sIdx, 1);
          placed.push({ ...cand, newBlack: score });
          const gain = applyWinnerToGrid(cand.material, cand.pose, grid);
          uncoveredRemaining = Math.max(0, uncoveredRemaining - gain);
          syncCoveredOverlay();
          lastImprovementMs = Math.round(nowMs() - startMs);
          emitProgress('cover', placed, placed, grid.targetPixels - uncoveredRemaining, coveredOverlay, true);
          unlockedAny = true;
          break;
        }
      }
      if (unlockedAny) {
        if (shouldYield) await yieldToUi();
        continue;
      }
    }

    const tailMode = coveredRatioSoFar >= 0.80;
    let winner: PlacedCandidate | null = null;

    if (stage === 'main') {
      if (shellScoreMask && pendingShell.length > 0) {
        rebuildShellScoreMask();
      }
      const runOpts: WavefrontSearchOptions = shellScoreMask && pendingShell.length > 0
        ? { ...strategySearchOpts, scoreMask: shellScoreMask }
        : strategySearchOpts;
      winner = findBestWavefrontPlacement(grid, materials, effectivePositionRange, tailMode, undefined, runOpts);
      if (!winner && !tailMode) {
        winner = findBestWavefrontPlacement(grid, materials, effectivePositionRange, true, undefined, runOpts);
      }

      const safeRadius = Math.sqrt(grid.safePixels / Math.PI) * grid.step;
      if (
        strategy === 'wavefront-lns' &&
        coveredRatioSoFar < 0.30 &&
        (safeRadius < 7 || !winner || winner.newBlack < Math.max(8, Math.floor(grid.targetPixels * 0.015)))
      ) {
        const boot = findSafeBootstrapPlacement(grid, materials, effectivePositionRange);
        if (boot && (!winner || boot.newBlack > winner.newBlack)) {
          winner = boot;
        }
      }
      if (!winner && coveredRatioSoFar < edgeSwitchRatio) {
        winner = findSafeBootstrapPlacement(grid, materials, effectivePositionRange);
      }

      if (
        !winner ||
        (coveredRatioSoFar >= edgeSwitchRatio &&
          winner.newBlack <= Math.max(2, Math.floor(grid.targetPixels * 0.002)))
      ) {
        if (layer > 0) {
          stage = 'edge';
          safePixelsAtStageLeave = grid.safePixels;
          if (!winner) {
            winner = findBestEdgeCornerPlacement(grid, cornerMaterials, effectivePositionRange);
          }
        }
      }
    }

    if (stage === 'edge' && !winner) {
      winner = findBestEdgeCornerPlacement(grid, cornerMaterials, effectivePositionRange);
      if (!winner || winner.newBlack < 256) {
        stage = 'exhaustive';
        winner = null;
        consecutiveNoSolidGain = 0;
      }
    }

    if (stage === 'exhaustive' && !winner) {
      winner = findExhaustiveCellPlacement(
        grid,
        cornerMaterials,
        effectivePositionRange,
        failedExhaustive,
        coveredRatioSoFar < 0.85
      );
    }

    if (!winner) {
      if (layer === 0) {
        warnings.push({ key: 'extra.blackAreaFill.warning.zonesDisjoint' });
      } else if (coveredRatioSoFar < targetCoverage - 0.0005) {
        phase1Saturated = true;
      }
      break;
    }

    placed.push(winner);
    const newlyCovered = applyWinnerToGrid(winner.material, winner.pose, grid);
    uncoveredRemaining = Math.max(0, uncoveredRemaining - newlyCovered);

    const nextCoveredRatio = 1 - uncoveredRemaining / grid.targetPixels;
    if (
      stage !== 'main' &&
      nextCoveredRatio < edgeSwitchRatio &&
      grid.safePixels >= safePixelsAtStageLeave + Math.max(12, Math.floor(safePixelsAtStageLeave * 0.12))
    ) {
      stage = 'main';
      consecutiveNoSolidGain = 0;
    }

    if (newlyCovered > 0 && stage === 'exhaustive') {
      const aabb = computeCandidateWorldAabb(winner.material, winner.pose);
      const gx0 = Math.max(0, Math.floor((aabb.minX - grid.originX) * grid.invStep) - 6);
      const gx1 = Math.min(grid.width - 1, Math.floor((aabb.maxX - grid.originX) * grid.invStep) + 6);
      const gy0 = Math.max(0, Math.floor((aabb.minY - grid.originY) * grid.invStep) - 6);
      const gy1 = Math.min(grid.height - 1, Math.floor((aabb.maxY - grid.originY) * grid.invStep) + 6);
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const row = gy * grid.width;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          failedExhaustive[row + gx] = 0;
        }
      }
    }

    if (newlyCovered === 0) {
      consecutiveNoSolidGain += 1;
      if (consecutiveNoSolidGain >= 20) {
        if (stage !== 'exhaustive') {
          stage = 'exhaustive';
          consecutiveNoSolidGain = 0;
        } else {
          phase1Saturated = 1 - uncoveredRemaining / grid.targetPixels < targetCoverage - 0.0005;
          break;
        }
      }
    } else {
      consecutiveNoSolidGain = 0;
    }

    syncCoveredOverlay();
    lastImprovementMs = Math.round(nowMs() - startMs);
    emitProgress(
      'cover',
      placed,
      placed,
      grid.targetPixels - uncoveredRemaining,
      coveredOverlay,
      true
    );

    if (shouldYield) {
      await yieldToUi();
    }
  }

  if (isAborted()) {
    return emptyResult(true);
  }

  if (!placed.length) {
    return emptyResult(false);
  }

  const initialAudit = verifyStackLegalityFrom(placed, 0, grid, effectivePositionRange);
  let globalBest: PlacedCandidate[] = placed.slice();
  let globalBestAudit: VerifiedStackAudit = initialAudit.legal
    ? initialAudit
    : {
        legal: true,
        coveredPixels: grid.targetPixels - uncoveredRemaining,
        outsideSpillPixels: 0,
        nonBlackLeakPixels: 0,
        composite: coveredOverlay.slice()
      };
  phase1LayerCount = globalBest.length;

  const targetCoveredPixels = Math.min(
    Math.ceil(targetCoverage * grid.targetPixels),
    globalBestAudit.coveredPixels
  );

  const optStartMs = nowMs();
  const optDeadlineMs = Number.isFinite(maxOptimizeMs) ? optStartMs + maxOptimizeMs : Infinity;
  const isOptTimeUp = () => nowMs() >= optDeadlineMs;

  // =========================================================================
  // PHASE 2A: Deterministic Reduction Passes (strict bilinear-safe).
  // =========================================================================
  const runDeterministicReduction = async (
    stack: PlacedCandidate[],
    stackAudit: VerifiedStackAudit,
    emitOnGlobalBest: boolean
  ): Promise<{ stack: PlacedCandidate[]; audit: VerifiedStackAudit }> => {
    let current = stack.slice();
    let currentAudit = stackAudit;
    let improved = true;

    const commitImprovement = (next: PlacedCandidate[], nextAudit: VerifiedStackAudit) => {
      current = next;
      currentAudit = nextAudit;
      improved = true;
      if (
        emitOnGlobalBest &&
        (current.length < globalBest.length ||
          (current.length === globalBest.length && currentAudit.coveredPixels > globalBestAudit.coveredPixels))
      ) {
        globalBest = current.slice();
        globalBestAudit = currentAudit;
        lastImprovementMs = Math.round(nowMs() - startMs);
        emitProgress(
          'optimize-deterministic',
          current,
          globalBest,
          globalBestAudit.coveredPixels,
          globalBestAudit.composite,
          true
        );
      }
    };

    while (improved && current.length > 1 && !isAborted() && !isStopAndApply() && !isOptTimeUp()) {
      improved = false;

      // Pass 1: Strict 1 -> 0 redundancy pruning (O(1) unique-coverage pre-filter).
      const { counts: uniqueCounts } = computeUniqueContributions(current, grid);
      const slackPixels = Math.max(0, currentAudit.coveredPixels - targetCoveredPixels);
      const order = Array.from({ length: current.length }, (_, idx) => idx)
        .filter((idx) => uniqueCounts[idx] <= slackPixels)
        .sort((a, b) => uniqueCounts[a] - uniqueCounts[b] || b - a);

      for (const removeIdx of order) {
        if (isAborted() || isStopAndApply() || isOptTimeUp()) break;
        if (current.length <= 1 || removeIdx >= current.length) continue;
        const trial = current.slice();
        trial.splice(removeIdx, 1);
        const audit = verifyStackLegalityFrom(trial, removeIdx, grid, effectivePositionRange);
        if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
          commitImprovement(trial, audit);
          break;
        }
        if (shouldYield && nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
          emitProgress(
            'optimize-deterministic',
            current,
            globalBest,
            globalBestAudit.coveredPixels,
            globalBestAudit.composite,
            false
          );
          await yieldToUi();
        }
      }
      if (improved || isAborted() || isStopAndApply() || isOptTimeUp()) continue;

      // Pass 2: Remove-1 + Expand-Neighbor (try up to 10 lowest-unique layers).
      const { counts: uCounts2 } = computeUniqueContributions(current, grid);
      const aabbs = current.map((c) => computeCandidateWorldAabb(c.material, c.pose));
      const expandOrder = Array.from({ length: current.length }, (_, idx) => idx)
        .sort((a, b) => uCounts2[a] - uCounts2[b])
        .slice(0, 10);

      const safeScratch = new Uint8Array(grid.width * grid.height);
      const scoreScratch = new Uint8Array(grid.width * grid.height);

      for (const removeIdx of expandOrder) {
        if (isAborted() || isStopAndApply() || isOptTimeUp() || improved) break;
        const removedSet = new Set([removeIdx]);
        const { gapMask, gapCount, gapAabb } = buildGapMaskForRemoval(current, removedSet, grid);
        if (gapCount <= 0) continue;

        const trialBase = current.slice();
        trialBase.splice(removeIdx, 1);

        // Find up to 3 closest neighboring layers whose AABB overlaps the gap.
        const neighbors: number[] = [];
        for (let j = 0; j < trialBase.length; j += 1) {
          const origIdx = j < removeIdx ? j : j + 1;
          if (aabbsOverlap(aabbs[origIdx], gapAabb, 14)) {
            neighbors.push(j);
          }
        }
        neighbors.sort((a, b) => {
          const origA = a < removeIdx ? a : a + 1;
          const origB = b < removeIdx ? b : b + 1;
          return uCounts2[origA] - uCounts2[origB];
        });

        for (let nIdx = 0; nIdx < Math.min(3, neighbors.length); nIdx += 1) {
          if (isAborted() || isStopAndApply() || isOptTimeUp()) break;
          const j = neighbors[nIdx];
          buildSafeMaskPrefix(trialBase, j, grid, safeScratch);

          scoreScratch.set(gapMask);
          paintCandidateBlackIntoMask(trialBase[j].material, trialBase[j].pose, grid, scoreScratch);

          const baseScore = evaluatePlacementWithMasks(
            trialBase[j].material,
            trialBase[j].pose,
            grid,
            safeScratch,
            scoreScratch,
            effectivePositionRange,
            0,
            false
          );
          if (baseScore < 0) continue;

          const expanded = refineCandidateWithMasks(
            { material: trialBase[j].material, pose: trialBase[j].pose, newBlack: baseScore },
            grid,
            safeScratch,
            scoreScratch,
            effectivePositionRange
          );
          if (expanded.newBlack <= baseScore) continue;

          const trial = trialBase.slice();
          trial[j] = expanded;
          const audit = verifyStackLegalityFrom(trial, Math.min(removeIdx, j), grid, effectivePositionRange);
          if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
            commitImprovement(trial, audit);
            break;
          }
        }

        if (shouldYield) {
          if (nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
            emitProgress(
              'optimize-deterministic',
              current,
              globalBest,
              globalBestAudit.coveredPixels,
              globalBestAudit.composite,
              false
            );
          }
          await yieldToUi();
        }
      }
      if (improved || isAborted() || isStopAndApply() || isOptTimeUp()) continue;

      // Pass 3: Pair consolidation (2 -> 1 replacement for spatially close layers).
      const pairCandidates: Array<{ i: number; j: number; score: number }> = [];
      for (let i = 0; i < current.length; i += 1) {
        for (let j = i + 1; j < current.length; j += 1) {
          if (!aabbsOverlap(aabbs[i], aabbs[j], 10)) continue;
          pairCandidates.push({ i, j, score: uCounts2[i] + uCounts2[j] });
        }
      }
      pairCandidates.sort((a, b) => a.score - b.score);

      const maxPairs = Math.min(strategy === 'block-tiling' ? 12 : 8, pairCandidates.length);
      for (let p = 0; p < maxPairs; p += 1) {
        if (isAborted() || isStopAndApply() || isOptTimeUp() || improved) break;
        const { i, j } = pairCandidates[p];
        const removedSet = new Set([i, j]);
        const { gapMask, gapCount, gapAabb, centroidX, centroidY } = buildGapMaskForRemoval(
          current,
          removedSet,
          grid
        );
        if (gapCount <= 0) continue;

        buildSafeMaskPrefix(current, i, grid, safeScratch);
        const replacement = findSingleReplacementForGap(
          gapMask,
          gapCount,
          gapAabb,
          centroidX,
          centroidY,
          safeScratch,
          grid,
          materials,
          effectivePositionRange
        );
        if (!replacement) continue;

        const trial: PlacedCandidate[] = [];
        for (let idx = 0; idx < current.length; idx += 1) {
          if (idx === i) {
            trial.push(replacement);
          } else if (idx !== j) {
            trial.push(current[idx]);
          }
        }
        const audit = verifyStackLegalityFrom(trial, i, grid, effectivePositionRange);
        if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
          commitImprovement(trial, audit);
          break;
        }

        if (shouldYield) {
          if (nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
            emitProgress(
              'optimize-deterministic',
              current,
              globalBest,
              globalBestAudit.coveredPixels,
              globalBestAudit.composite,
              false
            );
          }
          await yieldToUi();
        }
      }
    }

    return { stack: current, audit: currentAudit };
  };

  if (!isStopAndApply() && !isAborted() && globalBest.length > 1) {
    emitProgress(
      'optimize-deterministic',
      globalBest,
      globalBest,
      globalBestAudit.coveredPixels,
      globalBestAudit.composite,
      true
    );
    const reduced = await runDeterministicReduction(globalBest, globalBestAudit, true);
    globalBest = reduced.stack;
    globalBestAudit = reduced.audit;
  }

  // =========================================================================
  // PHASE 2B: Unlimited-time continuous optimization (LNS + Randomized Restarts).
  // Runs until user clicks "Stop & Apply" or "Cancel" (or test caps reached).
  // =========================================================================
  const rng = createMulberry32((grid.targetPixels * 2654435761) ^ (globalBest.length * 97 + 1337));

  if (!isStopAndApply() && !isAborted() && globalBest.length > 1) {
    emitProgress(
      'optimize-search',
      globalBest,
      globalBest,
      globalBestAudit.coveredPixels,
      globalBestAudit.composite,
      false
    );
  }

  while (
    !isAborted() &&
    !isStopAndApply() &&
    globalBest.length > 1 &&
    trials < maxOptimizeRounds &&
    !isOptTimeUp()
  ) {
    trials += 1;

    const restartPeriod = strategy === 'wavefront-lns' ? 6 : 10;
    if (trials % restartPeriod === 0) {
      // Strategy B: Randomized Greedy Full Restart + Deterministic Compression.
      const restartGrid = buildFillGrid(targetPoly, dumpPoly);
      if (restartGrid) {
        const restartPlaced: PlacedCandidate[] = [];
        let restartUncovered = restartGrid.targetPixels;
        const restartBudget = Math.min(INTERNAL_MAX_LAYERS, globalBest.length + 12);

        for (let stepIdx = 0; stepIdx < restartBudget; stepIdx += 1) {
          if (isAborted() || isStopAndApply()) break;
          const covRatio = 1 - restartUncovered / restartGrid.targetPixels;
          if (restartUncovered <= 0 || covRatio >= targetCoverage) break;
          const tail = covRatio >= 0.80;
          const w = findBestWavefrontPlacement(restartGrid, materials, effectivePositionRange, tail, rng);
          if (!w) break;
          restartPlaced.push(w);
          const restartGain = applyWinnerToGrid(w.material, w.pose, restartGrid);
          restartUncovered = Math.max(0, restartUncovered - restartGain);
          if (shouldYield && stepIdx % 4 === 3) {
            await yieldToUi();
          }
        }

        if (!isAborted() && !isStopAndApply() && restartPlaced.length > 0) {
          const audit = verifyStackLegalityFrom(restartPlaced, 0, grid, effectivePositionRange);
          if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
            const compressed = await runDeterministicReduction(restartPlaced, audit, false);
            if (
              compressed.stack.length < globalBest.length ||
              (compressed.stack.length === globalBest.length &&
                compressed.audit.coveredPixels > globalBestAudit.coveredPixels)
            ) {
              globalBest = compressed.stack;
              globalBestAudit = compressed.audit;
              lastImprovementMs = Math.round(nowMs() - startMs);
              emitProgress(
                'optimize-search',
                globalBest,
                globalBest,
                globalBestAudit.coveredPixels,
                globalBestAudit.composite,
                true
              );
            }
          }
        }
      }
    } else {
      // Strategy A: Large Neighborhood Search (Ruin k spatially close layers, recreate in <= k - 1).
      const n = globalBest.length;
      const maxK = strategy === 'wavefront-lns' ? 9 : 6;
      const k = Math.min(n, 3 + Math.floor(rng() * (maxK - 2)));
      const { counts: uCounts } = computeUniqueContributions(globalBest, grid);
      const aabbs = globalBest.map((c) => computeCandidateWorldAabb(c.material, c.pose));

      // Bias seed selection toward lower-contribution layers.
      const sortedBySmall = Array.from({ length: n }, (_, idx) => idx)
        .sort((a, b) => uCounts[a] - uCounts[b]);
      const seedPool = Math.max(1, Math.ceil(n * 0.65));
      const seedIdx = sortedBySmall[Math.floor(rng() * seedPool)];
      const seedCenterX = (aabbs[seedIdx].minX + aabbs[seedIdx].maxX) * 0.5;
      const seedCenterY = (aabbs[seedIdx].minY + aabbs[seedIdx].maxY) * 0.5;

      const nearest = Array.from({ length: n }, (_, idx) => {
        const cx = (aabbs[idx].minX + aabbs[idx].maxX) * 0.5;
        const cy = (aabbs[idx].minY + aabbs[idx].maxY) * 0.5;
        return { idx, distSq: (cx - seedCenterX) ** 2 + (cy - seedCenterY) ** 2 };
      })
        .sort((a, b) => a.distSq - b.distSq)
        .slice(0, k);

      const ruinedSet = new Set(nearest.map((entry) => entry.idx));
      // Keep surviving prefix and valid surviving suffix; any broken survivor joins ruinedSet.
      const survivors: PlacedCandidate[] = [];
      const tempSafe = new Uint8Array(grid.width * grid.height);
      const tempTrans = new Float32Array(grid.width * grid.height);
      const tempSubSafe = new Uint8Array(grid.width * grid.height * 5);
      tempSafe.set(grid.maskDumpSafe);
      for (let idx = 0; idx < grid.width * grid.height; idx += 1) {
        tempTrans[idx] = grid.maskDump[idx] === 1 ? 0 : 1;
      }
      initSubSafeTrans(grid.maskDumpSafe, tempSubSafe);
      let ruinedCount = 0;

      for (let i = 0; i < n; i += 1) {
        if (ruinedSet.has(i)) {
          ruinedCount += 1;
          continue;
        }
        const entry = globalBest[i];
        const ok = evaluatePlacementWithMasks(
          entry.material,
          entry.pose,
          grid,
          tempSafe,
          null,
          effectivePositionRange,
          0,
          false
        );
        if (ok >= 0) {
          survivors.push(entry);
          paintCandidateBlackIntoMask(entry.material, entry.pose, grid, tempSafe, undefined, tempTrans, tempSubSafe);
        } else {
          ruinedCount += 1;
        }
      }

      const refillBudget = ruinedCount - 1;
      if (refillBudget >= 1) {
        // Build working grid initialized to surviving layers' safe, transmittance & uncovered masks.
        const total = grid.width * grid.height;
        let safeCount = 0;
        let uncoveredCount = 0;
        const maskSafe = new Uint8Array(tempSafe);
        const subSafeTrans = new Uint8Array(tempSubSafe);
        const maskUncovered = new Uint8Array(total);
        const blackTransmittance = new Float32Array(tempTrans);
        for (let i = 0; i < total; i += 1) {
          if (maskSafe[i] === 1) safeCount += 1;
          if (grid.maskTarget[i] === 1 && maskSafe[i] === 0 && blackTransmittance[i] > SOLID_TRANSMITTANCE_THRESHOLD) {
            maskUncovered[i] = 1;
            uncoveredCount += 1;
          }
        }

        const workGrid: FillGrid = {
          ...grid,
          maskSafe,
          subSafeTrans,
          maskUncovered,
          blackTransmittance,
          safePixels: safeCount
        };

        const recreated = survivors.slice();
        const maxAllowedUncovered = grid.targetPixels - targetCoveredPixels;

        for (let add = 0; add < refillBudget; add += 1) {
          if (isAborted() || isStopAndApply() || uncoveredCount <= maxAllowedUncovered) break;
          const tail = uncoveredCount < Math.max(20, grid.targetPixels * 0.12);
          const w = findBestWavefrontPlacement(workGrid, materials, effectivePositionRange, tail, rng);
          if (!w) break;
          recreated.push(w);
          const gain = applyWinnerToGrid(w.material, w.pose, workGrid);
          uncoveredCount = Math.max(0, uncoveredCount - gain);
        }

        if (
          !isAborted() &&
          !isStopAndApply() &&
          uncoveredCount <= maxAllowedUncovered &&
          recreated.length < globalBest.length
        ) {
          const audit = verifyStackLegalityFrom(recreated, 0, grid, effectivePositionRange);
          if (audit.legal && audit.coveredPixels >= targetCoveredPixels) {
            const compressed = await runDeterministicReduction(recreated, audit, false);
            if (compressed.stack.length < globalBest.length) {
              globalBest = compressed.stack;
              globalBestAudit = compressed.audit;
              lastImprovementMs = Math.round(nowMs() - startMs);
              emitProgress(
                'optimize-search',
                globalBest,
                globalBest,
                globalBestAudit.coveredPixels,
                globalBestAudit.composite,
                true
              );
            }
          }
        }
      }
    }

    if (nowMs() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
      emitProgress(
        'optimize-search',
        globalBest,
        globalBest,
        globalBestAudit.coveredPixels,
        globalBestAudit.composite,
        false
      );
    }

    if (shouldYield) {
      await yieldToUi();
    }
  }

  if (isAborted() && !isStopAndApply()) {
    return emptyResult(true);
  }

  const coveredRatio = grid.targetPixels > 0 ? globalBestAudit.coveredPixels / grid.targetPixels : 0;
  if (globalBest.length > 0 && coveredRatio < targetCoverage - 0.005) {
    warnings.push({
      key: 'extra.blackAreaFill.warning.partialCoverage',
      params: { coverage: Math.round(coveredRatio * 100) }
    });
  }

  const finalPreview = buildPreviewFrame(grid, globalBestAudit.composite);
  return {
    strategy,
    decorations: toDecorationLayers(globalBest),
    coveredRatio,
    targetPixels: grid.targetPixels,
    coveredPixels: globalBestAudit.coveredPixels,
    outsideSpillPixels: globalBestAudit.outsideSpillPixels,
    nonBlackLeakPixels: globalBestAudit.nonBlackLeakPixels,
    phase1LayerCount: phase1LayerCount ?? globalBest.length,
    phase1Saturated,
    trials,
    elapsedMs: Math.round(nowMs() - startMs),
    preview: finalPreview,
    cancelled: false,
    warnings
  };
}
