import { gafSources } from '../../mock/gafManifest';
import type { PartOption } from '../../types/role';
import { autoCreateDecorationRuntimeManifest } from '../runtime/autoCreateGafRuntimeManifest';
import { resolveGafFrameOneDisplayList, type GafTextureDisplayItem } from '../runtime/gafFrameDisplayList';
import type { Vec2 } from './pinOutlineGeometry';

export interface DecodedAtlasRgba {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export const PIXEL_TRANSPARENT = 0;
export const PIXEL_BLACK = 1;
export const PIXEL_NON_BLACK = 2;
export const PIXEL_BLACK_FRINGE = 3;

export const OPAQUE_ALPHA_THRESHOLD = 4;
export const SOLID_BLACK_ALPHA_THRESHOLD = 245;

const MAX_BLACK_CHROMA = 12;
const OPAQUE_BILINEAR_PAD = 0.55;
const NON_BLACK_BILINEAR_PAD = 0.65;
const MIN_USABLE_BLACK_PIXELS = 25;
const DET_EPSILON = 1e-12;

export interface LocalBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface BlackFillMaterial {
  option: PartOption;
  originX: number;
  originY: number;
  width: number;
  height: number;
  /** `width * height`, values: 0=transparent, 1=solid black, 2=non-black opaque/fringe, 3=black fringe. */
  classes: Uint8Array;
  /** `width * height`, alpha (0..255) for strictly pure-black pixels (not touching non-black). */
  blackAlpha: Uint8Array;
  /** `width * height`, 1 iff all 4 WebGL 2x2 bilinear taps at `(x,y)..(x+1,y+1)` are `PIXEL_BLACK`. */
  readonly bilinearSafeBlack: Uint8Array;
  blackCount: number;
  nonBlackCount: number;
  opaqueCount: number;
  blackRatio: number;
  blackCentroidX: number;
  blackCentroidY: number;
  nonBlackCentroidX: number;
  nonBlackCentroidY: number;
  /** Unit vector pointing from non-black centroid toward black centroid. */
  sepDirX: number;
  sepDirY: number;
  sepLength: number;
  /** Actual solid PIXEL_BLACK point furthest from nonBlackCentroid (critical for symmetric black frames). */
  blackTipX: number;
  blackTipY: number;
  blackTipDirX: number;
  blackTipDirY: number;
  opaqueRadius: number;
  opaqueHull: readonly Vec2[];
  nonBlackHull: readonly Vec2[];
  blackBox: LocalBox;
  nonBlackBox: LocalBox;
  opaqueBox: LocalBox;
}

interface RasterItem {
  regionX: number;
  regionY: number;
  regionW: number;
  regionH: number;
  alpha: number;
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

const materialPoolCache = new WeakMap<Uint8Array, Map<string, BlackFillMaterial[]>>();
const atlasPromiseCache = new Map<string, Promise<DecodedAtlasRgba>>();

function displayItemsForOption(option: PartOption): RasterItem[] {
  const timelineId = autoCreateDecorationRuntimeManifest.timelinesByLinkage[option.code];
  if (timelineId) {
    const items: GafTextureDisplayItem[] = resolveGafFrameOneDisplayList(
      autoCreateDecorationRuntimeManifest,
      timelineId
    );
    const out: RasterItem[] = [];
    for (const item of items) {
      if (!(item.alpha > 0) || item.region.width <= 0 || item.region.height <= 0) continue;
      out.push({
        regionX: item.region.x,
        regionY: item.region.y,
        regionW: item.region.width,
        regionH: item.region.height,
        alpha: item.alpha,
        a: item.matrix.a,
        b: item.matrix.b,
        c: item.matrix.c,
        d: item.matrix.d,
        tx: item.matrix.tx,
        ty: item.matrix.ty
      });
    }
    if (out.length > 0) return out;
  }

  const atlas = option.atlas;
  if (!atlas || atlas.width <= 0 || atlas.height <= 0) return [];
  const scale = atlas.scale || 1;
  const sx = atlas.runtimeDisplayWidth && atlas.runtimeDisplayWidth > 0
    ? atlas.runtimeDisplayWidth / atlas.width
    : scale;
  const sy = atlas.runtimeDisplayHeight && atlas.runtimeDisplayHeight > 0
    ? atlas.runtimeDisplayHeight / atlas.height
    : scale;
  const pivotX = atlas.runtimePivotX ?? atlas.pivotX;
  const pivotY = atlas.runtimePivotY ?? atlas.pivotY;
  return [{
    regionX: atlas.x,
    regionY: atlas.y,
    regionW: atlas.width,
    regionH: atlas.height,
    alpha: 1,
    a: sx,
    b: 0,
    c: 0,
    d: sy,
    tx: -pivotX * sx,
    ty: -pivotY * sy
  }];
}

export function rasterizeOptionToRgba(
  option: PartOption,
  atlas: DecodedAtlasRgba
): { originX: number; originY: number; width: number; height: number; rgba: Uint8Array } | null {
  const items = displayItemsForOption(option);
  if (!items.length) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of items) {
    const corners: readonly [number, number][] = [
      [0, 0],
      [item.regionW, 0],
      [0, item.regionH],
      [item.regionW, item.regionH]
    ];
    for (const [cx, cy] of corners) {
      const wx = item.a * cx + item.c * cy + item.tx;
      const wy = item.b * cx + item.d * cy + item.ty;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy;
      if (wy > maxY) maxY = wy;
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX <= minX || maxY <= minY) {
    return null;
  }

  const originX = Math.floor(minX);
  const originY = Math.floor(minY);
  const width = Math.max(1, Math.ceil(maxX) - originX);
  const height = Math.max(1, Math.ceil(maxY) - originY);
  const rgba = new Uint8Array(width * height * 4);

  for (const item of items) {
    const det = item.a * item.d - item.b * item.c;
    if (Math.abs(det) <= DET_EPSILON) continue;
    const invDet = 1 / det;

    for (let py = 0; py < height; py += 1) {
      const ly = originY + py + 0.5;
      const dy = ly - item.ty;
      for (let px = 0; px < width; px += 1) {
        const lx = originX + px + 0.5;
        const dx = lx - item.tx;
        const fx = (item.d * dx - item.c * dy) * invDet;
        const fy = (-item.b * dx + item.a * dy) * invDet;
        if (fx < 0 || fx >= item.regionW || fy < 0 || fy >= item.regionH) continue;

        const ax = Math.floor(item.regionX + fx);
        const ay = Math.floor(item.regionY + fy);
        if (ax < 0 || ax >= atlas.width || ay < 0 || ay >= atlas.height) continue;

        const srcIdx = (ay * atlas.width + ax) * 4;
        const srcA = (atlas.rgba[srcIdx + 3] / 255) * item.alpha;
        if (srcA <= 0) continue;

        const dstIdx = (py * width + px) * 4;
        const dstA = rgba[dstIdx + 3] / 255;
        const outA = srcA + dstA * (1 - srcA);
        if (outA <= 0) continue;

        const invOutA = 1 / outA;
        rgba[dstIdx] = Math.round((atlas.rgba[srcIdx] * srcA + rgba[dstIdx] * dstA * (1 - srcA)) * invOutA);
        rgba[dstIdx + 1] = Math.round((atlas.rgba[srcIdx + 1] * srcA + rgba[dstIdx + 1] * dstA * (1 - srcA)) * invOutA);
        rgba[dstIdx + 2] = Math.round((atlas.rgba[srcIdx + 2] * srcA + rgba[dstIdx + 2] * dstA * (1 - srcA)) * invOutA);
        rgba[dstIdx + 3] = Math.round(outA * 255);
      }
    }
  }

  return { originX, originY, width, height, rgba };
}

function cross(o: Vec2, a: Vec2, b: Vec2): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/** Andrew's monotone chain 2D convex hull over a point cloud. */
function computeConvexHull(points: Vec2[]): Vec2[] {
  if (points.length <= 3) return points;
  const sorted = points.slice().sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const lower: Vec2[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function extractExpandedCornerPoints(
  classes: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  pad: number,
  match: (cls: number) => boolean
): Vec2[] {
  const pts: Vec2[] = [];
  for (let py = 0; py < height; py += 1) {
    let firstX = -1;
    let lastX = -1;
    const row = py * width;
    for (let px = 0; px < width; px += 1) {
      if (match(classes[row + px])) {
        if (firstX < 0) firstX = px;
        lastX = px;
      }
    }
    if (firstX >= 0) {
      const x0 = originX + firstX - pad;
      const x1 = originX + lastX + 1 + pad;
      const y0 = originY + py - pad;
      const y1 = originY + py + 1 + pad;
      pts.push({ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 });
    }
  }
  return pts;
}

export function buildBlackFillMaterial(
  option: PartOption,
  atlas: DecodedAtlasRgba,
  blackThreshold: number
): BlackFillMaterial | null {
  const raster = rasterizeOptionToRgba(option, atlas);
  if (!raster) return null;

  const { originX, originY, width, height, rgba } = raster;
  const total = width * height;
  const rawClasses = new Uint8Array(total);

  for (let i = 0; i < total; i += 1) {
    const rgbaIdx = i * 4;
    const a = rgba[rgbaIdx + 3];
    if (a < OPAQUE_ALPHA_THRESHOLD) continue;

    const r = rgba[rgbaIdx];
    const g = rgba[rgbaIdx + 1];
    const b = rgba[rgbaIdx + 2];
    const maxRgb = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minRgb = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const chroma = maxRgb - minRgb;

    const isDarkRgb = maxRgb <= blackThreshold && chroma <= MAX_BLACK_CHROMA;
    const isBlack = a >= SOLID_BLACK_ALPHA_THRESHOLD && isDarkRgb;
    const isBlackFringe =
      !isBlack &&
      a < SOLID_BLACK_ALPHA_THRESHOLD &&
      maxRgb <= blackThreshold + 12 &&
      chroma <= MAX_BLACK_CHROMA;

    if (isBlack) rawClasses[i] = PIXEL_BLACK;
    else if (isBlackFringe) rawClasses[i] = PIXEL_BLACK_FRINGE;
    else rawClasses[i] = PIXEL_NON_BLACK;
  }

  // 1-pixel morphological dilation of PIXEL_NON_BLACK into adjacent opaque pixels so
  // WebGL bilinear texture filtering cannot bleed colored halos into the pure-black zone.
  const classes = new Uint8Array(rawClasses);
  for (let py = 0; py < height; py += 1) {
    const row = py * width;
    for (let px = 0; px < width; px += 1) {
      const idx = row + px;
      const cls = rawClasses[idx];
      if (cls !== PIXEL_BLACK && cls !== PIXEL_BLACK_FRINGE) continue;
      let touchesNonBlack = false;
      for (let dy = -1; dy <= 1 && !touchesNonBlack; dy += 1) {
        const ny = py + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = px + dx;
          if (nx < 0 || nx >= width) continue;
          if (rawClasses[nRow + nx] === PIXEL_NON_BLACK) {
            touchesNonBlack = true;
            break;
          }
        }
      }
      if (touchesNonBlack) {
        classes[idx] = PIXEL_NON_BLACK;
      }
    }
  }

  // Exact WebGL 2x2 bilinear-opaque black map: 1 iff all 4 bilinear taps `(px,py)..(px+1,py+1)`
  // are solid `PIXEL_BLACK`, guaranteeing a >= 245 pure black at any upscale/rotation.
  const bilinearSafeBlack = new Uint8Array(total);
  for (let py = 0; py < height - 1; py += 1) {
    const row = py * width;
    const nextRow = (py + 1) * width;
    for (let px = 0; px < width - 1; px += 1) {
      if (
        classes[row + px] === PIXEL_BLACK &&
        classes[row + px + 1] === PIXEL_BLACK &&
        classes[nextRow + px] === PIXEL_BLACK &&
        classes[nextRow + px + 1] === PIXEL_BLACK
      ) {
        bilinearSafeBlack[row + px] = 1;
      }
    }
  }

  // Strictly pure-black alpha map (solid black + dark pure-black fringe NOT adjacent to non-black)
  // used to track multi-layer alpha compositing toward solid black along polygon borders.
  const blackAlpha = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const cls = classes[i];
    if (cls !== PIXEL_BLACK && cls !== PIXEL_BLACK_FRINGE) continue;
    const rgbaIdx = i * 4;
    const r = rgba[rgbaIdx];
    const g = rgba[rgbaIdx + 1];
    const b = rgba[rgbaIdx + 2];
    const maxRgb = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minRgb = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (maxRgb <= blackThreshold && maxRgb - minRgb <= MAX_BLACK_CHROMA) {
      blackAlpha[i] = rgba[rgbaIdx + 3];
    }
  }

  let blackCount = 0;
  let nonBlackCount = 0;
  let blackSumX = 0;
  let blackSumY = 0;
  let nonBlackSumX = 0;
  let nonBlackSumY = 0;
  let opaqueRadiusSq = 0;

  const blackBox: LocalBox = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const nonBlackBox: LocalBox = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const opaqueBox: LocalBox = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };

  for (let py = 0; py < height; py += 1) {
    const ly = originY + py + 0.5;
    const row = py * width;
    for (let px = 0; px < width; px += 1) {
      const cls = classes[row + px];
      if (cls === PIXEL_TRANSPARENT) continue;

      const lx = originX + px + 0.5;
      const rSq = lx * lx + ly * ly;
      if (rSq > opaqueRadiusSq) opaqueRadiusSq = rSq;

      if (lx < opaqueBox.minX) opaqueBox.minX = lx;
      if (lx > opaqueBox.maxX) opaqueBox.maxX = lx;
      if (ly < opaqueBox.minY) opaqueBox.minY = ly;
      if (ly > opaqueBox.maxY) opaqueBox.maxY = ly;

      if (cls === PIXEL_BLACK) {
        blackCount += 1;
        blackSumX += lx;
        blackSumY += ly;
        if (lx < blackBox.minX) blackBox.minX = lx;
        if (lx > blackBox.maxX) blackBox.maxX = lx;
        if (ly < blackBox.minY) blackBox.minY = ly;
        if (ly > blackBox.maxY) blackBox.maxY = ly;
      } else if (cls === PIXEL_NON_BLACK) {
        nonBlackCount += 1;
        nonBlackSumX += lx;
        nonBlackSumY += ly;
        if (lx < nonBlackBox.minX) nonBlackBox.minX = lx;
        if (lx > nonBlackBox.maxX) nonBlackBox.maxX = lx;
        if (ly < nonBlackBox.minY) nonBlackBox.minY = ly;
        if (ly > nonBlackBox.maxY) nonBlackBox.maxY = ly;
      }
    }
  }

  if (blackCount < MIN_USABLE_BLACK_PIXELS) return null;

  opaqueBox.minX -= 0.5 + OPAQUE_BILINEAR_PAD;
  opaqueBox.minY -= 0.5 + OPAQUE_BILINEAR_PAD;
  opaqueBox.maxX += 0.5 + OPAQUE_BILINEAR_PAD;
  opaqueBox.maxY += 0.5 + OPAQUE_BILINEAR_PAD;

  const opaqueCount = blackCount + nonBlackCount;
  const blackCentroidX = blackSumX / blackCount;
  const blackCentroidY = blackSumY / blackCount;
  const nonBlackCentroidX = nonBlackCount > 0 ? nonBlackSumX / nonBlackCount : blackCentroidX;
  const nonBlackCentroidY = nonBlackCount > 0 ? nonBlackSumY / nonBlackCount : blackCentroidY;
  const sepDx = blackCentroidX - nonBlackCentroidX;
  const sepDy = blackCentroidY - nonBlackCentroidY;
  const sepLength = Math.hypot(sepDx, sepDy);
  const sepDirX = sepLength > 1e-4 ? sepDx / sepLength : 1;
  const sepDirY = sepLength > 1e-4 ? sepDy / sepLength : 0;

  let blackTipX = blackCentroidX;
  let blackTipY = blackCentroidY;
  let maxTipDistSq = -1;
  for (let py = 0; py < height; py += 1) {
    const ly = originY + py + 0.5;
    const row = py * width;
    for (let px = 0; px < width; px += 1) {
      if (classes[row + px] !== PIXEL_BLACK) continue;
      const lx = originX + px + 0.5;
      const dSq = (lx - nonBlackCentroidX) ** 2 + (ly - nonBlackCentroidY) ** 2;
      if (dSq > maxTipDistSq) {
        maxTipDistSq = dSq;
        blackTipX = lx;
        blackTipY = ly;
      }
    }
  }
  const tipDx = blackTipX - nonBlackCentroidX;
  const tipDy = blackTipY - nonBlackCentroidY;
  const tipLen = Math.hypot(tipDx, tipDy);
  const blackTipDirX = tipLen > 1e-4 ? tipDx / tipLen : sepDirX;
  const blackTipDirY = tipLen > 1e-4 ? tipDy / tipLen : sepDirY;

  const opaqueHull = computeConvexHull(
    extractExpandedCornerPoints(classes, width, height, originX, originY, OPAQUE_BILINEAR_PAD, (c) => c > 0)
  );
  const nonBlackHull = nonBlackCount > 0
    ? computeConvexHull(
        extractExpandedCornerPoints(classes, width, height, originX, originY, NON_BLACK_BILINEAR_PAD, (c) => c === PIXEL_NON_BLACK)
      )
    : [];

  return {
    option,
    originX,
    originY,
    width,
    height,
    classes,
    blackAlpha,
    bilinearSafeBlack,
    blackCount,
    nonBlackCount,
    opaqueCount,
    blackRatio: blackCount / opaqueCount,
    blackCentroidX,
    blackCentroidY,
    nonBlackCentroidX,
    nonBlackCentroidY,
    sepDirX,
    sepDirY,
    sepLength,
    blackTipX,
    blackTipY,
    blackTipDirX,
    blackTipDirY,
    opaqueRadius: Math.sqrt(opaqueRadiusSq),
    opaqueHull,
    nonBlackHull,
    blackBox,
    nonBlackBox: nonBlackCount > 0 ? nonBlackBox : blackBox,
    opaqueBox
  };
}

/**
 * Analyzes all camp-legal decorations and returns a diverse top-K pool ranked by
 * black ratio, total black area, and black/non-black spatial separation.
 */
export function analyzeBlackFillMaterials(
  decoOptions: readonly PartOption[],
  atlas: DecodedAtlasRgba,
  blackThreshold = 32,
  maxPoolSize = 22
): BlackFillMaterial[] {
  const threshold = Math.max(0, Math.min(255, Math.round(blackThreshold)));
  const cacheKey = `${threshold}:${maxPoolSize}:${decoOptions.map((o) => o.code).join(',')}`;
  let byKey = materialPoolCache.get(atlas.rgba);
  if (!byKey) {
    byKey = new Map();
    materialPoolCache.set(atlas.rgba, byKey);
  }
  const cached = byKey.get(cacheKey);
  if (cached) return cached;

  const all: BlackFillMaterial[] = [];
  for (const option of decoOptions) {
    const material = buildBlackFillMaterial(option, atlas, threshold);
    if (material) all.push(material);
  }

  if (all.length <= maxPoolSize) {
    all.sort((a, b) => b.blackRatio - a.blackRatio);
    byKey.set(cacheKey, all);
    return all;
  }

  const byRatio = [...all].sort((a, b) => b.blackRatio - a.blackRatio);
  const byArea = [...all].sort((a, b) => b.blackCount - a.blackCount);
  const byBridge = [...all].sort(
    (a, b) =>
      b.sepLength * b.blackRatio * Math.sqrt(b.blackCount) -
      a.sepLength * a.blackRatio * Math.sqrt(a.blackCount)
  );
  const compactBootstrapScore = (m: BlackFillMaterial): number => {
    const nbW = Math.max(1, m.nonBlackBox.maxX - m.nonBlackBox.minX);
    const nbH = Math.max(1, m.nonBlackBox.maxY - m.nonBlackBox.minY);
    const nbMin = Math.min(nbW, nbH);
    const blackSpan = Math.max(
      1,
      Math.max(m.blackBox.maxX - m.blackBox.minX, m.blackBox.maxY - m.blackBox.minY)
    );
    return m.blackRatio * (blackSpan / nbMin) * Math.sqrt(m.blackCount);
  };
  const byCompactBootstrap = [...all].sort(
    (a, b) => compactBootstrapScore(b) - compactBootstrapScore(a)
  );

  const selected: BlackFillMaterial[] = [];
  const seen = new Set<string>();
  const addFrom = (list: BlackFillMaterial[], quota: number) => {
    let added = 0;
    for (const item of list) {
      if (added >= quota || selected.length >= maxPoolSize) break;
      if (seen.has(item.option.id)) continue;
      seen.add(item.option.id);
      selected.push(item);
      added += 1;
    }
  };

  const quarter = Math.ceil(maxPoolSize / 4);
  addFrom(byRatio, quarter);
  addFrom(byBridge, quarter);
  addFrom(byCompactBootstrap, quarter);
  addFrom(byArea, maxPoolSize - selected.length);
  addFrom(byRatio, maxPoolSize - selected.length);

  byKey.set(cacheKey, selected);
  return selected;
}

/** Browser helper to decode `decorations.png` once into a reusable RGBA buffer. */
export function loadDecorationsAtlasRgba(url = gafSources.decorationsTexture): Promise<DecodedAtlasRgba> {
  const existing = atlasPromiseCache.get(url);
  if (existing) return existing;

  const promise = new Promise<DecodedAtlasRgba>((resolve, reject) => {
    if (typeof Image === 'undefined' || typeof document === 'undefined') {
      reject(new Error('Browser image decoding is unavailable in this environment.'));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('2D canvas context unavailable.');
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const data = ctx.getImageData(0, 0, width, height).data;
        resolve({ width, height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) });
      } catch (err) {
        atlasPromiseCache.delete(url);
        reject(err);
      }
    };
    img.onerror = () => {
      atlasPromiseCache.delete(url);
      reject(new Error(`Failed to load decorations atlas: ${url}`));
    };
    img.src = url;
  });

  atlasPromiseCache.set(url, promise);
  return promise;
}
