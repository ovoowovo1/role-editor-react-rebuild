import { gafSources } from '../../mock/gafManifest';
import type { PartOption } from '../../types/role';
import { autoCreateDecorationRuntimeManifest } from '../runtime/autoCreateGafRuntimeManifest';
import { resolveGafFrameOneDisplayList, type GafTextureDisplayItem } from '../runtime/gafFrameDisplayList';

export interface DecodedAtlasRgba {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const DET_EPSILON = 1e-12;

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

