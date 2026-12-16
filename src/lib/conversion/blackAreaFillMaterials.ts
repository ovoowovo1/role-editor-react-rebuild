import type { PartOption } from '../../types/role';
import type { Vec2 } from './pinOutlineGeometry';
import { rasterizeOptionToRgba, type DecodedAtlasRgba } from './decorationRaster';
export { rasterizeOptionToRgba, loadDecorationsAtlasRgba, type DecodedAtlasRgba } from './decorationRaster';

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
  /** `width * height`, alpha (0..255) for black texels, zero for non-black or transparent texels. */
  blackAlpha: Uint8Array;
  /** `width * height`, 1 iff all 4 WebGL 2x2 bilinear taps at `(x,y)..(x+1,y+1)` are fully opaque `PIXEL_BLACK`. */
  readonly bilinearSafeBlack: Uint8Array;
  /** Continuous opaque black surface per unit of non-black core. */
  rimQuality: number;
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

const materialPoolCache = new WeakMap<Uint8Array, Map<string, BlackFillMaterial[]>>();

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
  const classes = new Uint8Array(total);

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

    if (isBlack) classes[i] = PIXEL_BLACK;
    else if (isBlackFringe) classes[i] = PIXEL_BLACK_FRINGE;
    else classes[i] = PIXEL_NON_BLACK;
  }

  // The non-black hull already expands every texel by 0.65 past its edge,
  // enclosing the full bilinear footprint. Dilating classes again erases a
  // second ring of usable black and prevents neighbouring rims from meeting.

  // Exact WebGL 2x2 bilinear-opaque black map: 1 iff all 4 bilinear taps `(px,py)..(px+1,py+1)`
  // are fully opaque `PIXEL_BLACK`. Retain the true alpha for all other samples.
  const bilinearSafeBlack = new Uint8Array(total);
  for (let py = 0; py < height - 1; py += 1) {
    const row = py * width;
    const nextRow = (py + 1) * width;
    for (let px = 0; px < width - 1; px += 1) {
      if (
        classes[row + px] === PIXEL_BLACK && rgba[(row + px) * 4 + 3] === 255 &&
        classes[row + px + 1] === PIXEL_BLACK && rgba[(row + px + 1) * 4 + 3] === 255 &&
        classes[nextRow + px] === PIXEL_BLACK && rgba[(nextRow + px) * 4 + 3] === 255 &&
        classes[nextRow + px + 1] === PIXEL_BLACK && rgba[(nextRow + px + 1) * 4 + 3] === 255
      ) {
        bilinearSafeBlack[row + px] = 1;
      }
    }
  }

  // Strictly pure-black alpha map (solid black + dark pure-black fringe)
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
    rimQuality: (bilinearSafeBlack.reduce((sum, v) => sum + v, 0) + blackCount * 0.25) /
      (nonBlackCount ? (nonBlackBox.maxX - nonBlackBox.minX + 2) * (nonBlackBox.maxY - nonBlackBox.minY + 2) : 1),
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
  addFrom([...all].sort((a, b) => b.rimQuality - a.rimQuality), 2);
  addFrom(byRatio, Math.max(1, quarter - 1));
  addFrom(byBridge, quarter);
  addFrom(byCompactBootstrap, quarter);
  addFrom(byArea, maxPoolSize - selected.length);
  addFrom(byRatio, maxPoolSize - selected.length);

  byKey.set(cacheKey, selected);
  return selected;
}
