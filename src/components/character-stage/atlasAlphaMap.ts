import { Container, Sprite, type BaseTexture } from 'pixi.js';

export const ALPHA_HIT_THRESHOLD = 16;
const DET_EPSILON = 1e-12;

export interface AtlasAlphaMap {
  width: number;
  height: number;
  alpha: Uint8Array;
}

export type AlphaSampler = (baseTexture: BaseTexture, x: number, y: number) => number | null;

export interface OpaqueRegionBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SpriteHitShape {
  baseTexture: BaseTexture;
  frameX: number;
  frameY: number;
  frameWidth: number;
  frameHeight: number;
  resolution: number;
  anchorOffsetX: number;
  anchorOffsetY: number;
  alpha: number;
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
  det: number;
}

interface AffineMatrix2D {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

const IDENTITY_MATRIX: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

const alphaMapCache = new WeakMap<BaseTexture, AtlasAlphaMap | null>();
const opaqueRegionCache = new WeakMap<BaseTexture, Map<string, OpaqueRegionBounds | null>>();

function resolveResourceDimensions(
  baseTexture: BaseTexture,
  source: CanvasImageSource
): { width: number; height: number } {
  const img = source as Partial<HTMLImageElement & HTMLCanvasElement & ImageBitmap>;
  const width = baseTexture.realWidth || img.naturalWidth || img.width || 0;
  const height = baseTexture.realHeight || img.naturalHeight || img.height || 0;
  return {
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height))
  };
}

/**
 * Extracts and caches a 1-byte-per-pixel alpha buffer from a loaded Pixi BaseTexture.
 * Does not cache `null` while `baseTexture.valid` is false so late-loaded textures work.
 */
export function getAtlasAlphaMap(baseTexture: BaseTexture | null | undefined): AtlasAlphaMap | null {
  if (!baseTexture || !baseTexture.valid) return null;
  if (alphaMapCache.has(baseTexture)) {
    return alphaMapCache.get(baseTexture) ?? null;
  }

  const resource = baseTexture.resource as { source?: CanvasImageSource } | null | undefined;
  const source = resource?.source;
  if (!source || typeof document === 'undefined') {
    alphaMapCache.set(baseTexture, null);
    return null;
  }

  const { width, height } = resolveResourceDimensions(baseTexture, source);
  if (width <= 0 || height <= 0) {
    alphaMapCache.set(baseTexture, null);
    return null;
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      alphaMapCache.set(baseTexture, null);
      return null;
    }
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const total = width * height;
    const alpha = new Uint8Array(total);
    for (let i = 0; i < total; i += 1) {
      alpha[i] = rgba[i * 4 + 3];
    }
    const map: AtlasAlphaMap = { width, height, alpha };
    alphaMapCache.set(baseTexture, map);
    return map;
  } catch {
    alphaMapCache.set(baseTexture, null);
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function sampleAtlasAlpha(
  baseTexture: BaseTexture,
  x: number,
  y: number,
  customSampler?: AlphaSampler
): number | null {
  if (customSampler) {
    return customSampler(baseTexture, x, y);
  }
  const map = getAtlasAlphaMap(baseTexture);
  if (!map) return null;
  const px = Math.floor(x);
  const py = Math.floor(y);
  if (px < 0 || px >= map.width || py < 0 || py >= map.height) {
    return 0;
  }
  return map.alpha[py * map.width + px];
}

/**
 * Computes and caches the tight opaque pixel bounds within a texture frame.
 * Returns `undefined` when the alpha map is not available (caller falls back to full frame),
 * or `null` when the entire region is transparent.
 */
export function getOpaqueRegionBounds(
  baseTexture: BaseTexture,
  frameX: number,
  frameY: number,
  frameWidth: number,
  frameHeight: number,
  resolution = 1,
  threshold = ALPHA_HIT_THRESHOLD
): OpaqueRegionBounds | null | undefined {
  const map = getAtlasAlphaMap(baseTexture);
  if (!map) return undefined;

  let regionMap = opaqueRegionCache.get(baseTexture);
  if (!regionMap) {
    regionMap = new Map();
    opaqueRegionCache.set(baseTexture, regionMap);
  }
  const key = `${frameX},${frameY},${frameWidth},${frameHeight},${resolution},${threshold}`;
  if (regionMap.has(key)) {
    return regionMap.get(key);
  }

  const res = Number.isFinite(resolution) && resolution > 0 ? resolution : 1;
  const px0 = Math.max(0, Math.floor(frameX * res));
  const py0 = Math.max(0, Math.floor(frameY * res));
  const px1 = Math.min(map.width, Math.ceil((frameX + frameWidth) * res));
  const py1 = Math.min(map.height, Math.ceil((frameY + frameHeight) * res));

  let minPx = Infinity;
  let minPy = Infinity;
  let maxPx = -Infinity;
  let maxPy = -Infinity;

  for (let py = py0; py < py1; py += 1) {
    const rowOffset = py * map.width;
    for (let px = px0; px < px1; px += 1) {
      if (map.alpha[rowOffset + px] >= threshold) {
        if (px < minPx) minPx = px;
        if (px > maxPx) maxPx = px;
        if (py < minPy) minPy = py;
        if (py > maxPy) maxPy = py;
      }
    }
  }

  if (maxPx < minPx || maxPy < minPy) {
    regionMap.set(key, null);
    return null;
  }

  const bounds: OpaqueRegionBounds = {
    minX: Math.max(0, minPx / res - frameX),
    minY: Math.max(0, minPy / res - frameY),
    maxX: Math.min(frameWidth, (maxPx + 1) / res - frameX),
    maxY: Math.min(frameHeight, (maxPy + 1) / res - frameY)
  };
  regionMap.set(key, bounds);
  return bounds;
}

function multiplyAffine(parent: AffineMatrix2D, child: AffineMatrix2D): AffineMatrix2D {
  return {
    a: parent.a * child.a + parent.c * child.b,
    b: parent.b * child.a + parent.d * child.b,
    c: parent.a * child.c + parent.c * child.d,
    d: parent.b * child.c + parent.d * child.d,
    tx: parent.a * child.tx + parent.c * child.ty + parent.tx,
    ty: parent.b * child.tx + parent.d * child.ty + parent.ty
  };
}

function isSpriteLike(node: Container): node is Sprite {
  if (node instanceof Sprite) return true;
  const candidate = node as unknown as Partial<Sprite>;
  return Boolean(
    candidate.texture &&
    candidate.texture.baseTexture &&
    candidate.texture.frame &&
    candidate.anchor
  );
}

function collectSpriteShapes(
  node: Container,
  parentMatrix: AffineMatrix2D,
  parentAlpha: number,
  out: SpriteHitShape[]
): void {
  const children = node.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i] as Container;
    if (!child || child.visible === false || child.alpha <= 0) continue;

    child.transform.updateLocalTransform();
    const local = child.transform.localTransform;
    const composed = multiplyAffine(parentMatrix, local);
    const alpha = parentAlpha * child.alpha;

    if (isSpriteLike(child)) {
      const { frame, baseTexture } = child.texture;
      if (
        baseTexture &&
        frame &&
        Number.isFinite(frame.width) &&
        Number.isFinite(frame.height) &&
        frame.width > 0 &&
        frame.height > 0
      ) {
        const det = composed.a * composed.d - composed.b * composed.c;
        if (Math.abs(det) > DET_EPSILON) {
          const anchorX = Number.isFinite(child.anchor.x) ? child.anchor.x : 0;
          const anchorY = Number.isFinite(child.anchor.y) ? child.anchor.y : 0;
          const resolution = Number.isFinite(baseTexture.resolution) && baseTexture.resolution > 0
            ? baseTexture.resolution
            : 1;
          out.push({
            baseTexture,
            frameX: frame.x,
            frameY: frame.y,
            frameWidth: frame.width,
            frameHeight: frame.height,
            resolution,
            anchorOffsetX: anchorX * frame.width,
            anchorOffsetY: anchorY * frame.height,
            alpha,
            a: composed.a,
            b: composed.b,
            c: composed.c,
            d: composed.d,
            tx: composed.tx,
            ty: composed.ty,
            det
          });
        }
      }
    }

    if (child.children && child.children.length > 0) {
      collectSpriteShapes(child, composed, alpha, out);
    }
  }
}

export function extractContainerSpriteShapes(root: Container): SpriteHitShape[] {
  const shapes: SpriteHitShape[] = [];
  if (!root || !root.children || root.children.length === 0) return shapes;
  collectSpriteShapes(root, IDENTITY_MATRIX, 1, shapes);
  return shapes;
}

export function computeShapesTightLocalBounds(
  shapes: readonly SpriteHitShape[],
  alphaThreshold = ALPHA_HIT_THRESHOLD
): { localMinX: number; localMinY: number; localMaxX: number; localMaxY: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < shapes.length; i += 1) {
    const shape = shapes[i];
    const opaque = getOpaqueRegionBounds(
      shape.baseTexture,
      shape.frameX,
      shape.frameY,
      shape.frameWidth,
      shape.frameHeight,
      shape.resolution,
      alphaThreshold
    );
    if (opaque === null) continue;

    const sx0 = (opaque ? opaque.minX : 0) - shape.anchorOffsetX;
    const sy0 = (opaque ? opaque.minY : 0) - shape.anchorOffsetY;
    const sx1 = (opaque ? opaque.maxX : shape.frameWidth) - shape.anchorOffsetX;
    const sy1 = (opaque ? opaque.maxY : shape.frameHeight) - shape.anchorOffsetY;

    const x0 = shape.a * sx0 + shape.c * sy0 + shape.tx;
    const y0 = shape.b * sx0 + shape.d * sy0 + shape.ty;
    const x1 = shape.a * sx1 + shape.c * sy0 + shape.tx;
    const y1 = shape.b * sx1 + shape.d * sy0 + shape.ty;
    const x2 = shape.a * sx0 + shape.c * sy1 + shape.tx;
    const y2 = shape.b * sx0 + shape.d * sy1 + shape.ty;
    const x3 = shape.a * sx1 + shape.c * sy1 + shape.tx;
    const y3 = shape.b * sx1 + shape.d * sy1 + shape.ty;

    const loX = Math.min(x0, x1, x2, x3);
    const loY = Math.min(y0, y1, y2, y3);
    const hiX = Math.max(x0, x1, x2, x3);
    const hiY = Math.max(y0, y1, y2, y3);
    if (!Number.isFinite(loX) || !Number.isFinite(loY) || !Number.isFinite(hiX) || !Number.isFinite(hiY)) {
      continue;
    }
    if (loX < minX) minX = loX;
    if (loY < minY) minY = loY;
    if (hiX > maxX) maxX = hiX;
    if (hiY > maxY) maxY = hiY;
  }

  if (maxX < minX || maxY < minY) return null;
  return { localMinX: minX, localMinY: minY, localMaxX: maxX, localMaxY: maxY };
}

/**
 * Samples the maximum effective alpha (0..255) across all sprite shapes at `(localX, localY)`.
 * Returns `null` if a sprite frame covered the point but its atlas alpha map is unavailable.
 */
export function sampleShapesAlphaAt(
  shapes: readonly SpriteHitShape[],
  localX: number,
  localY: number,
  customSampler?: AlphaSampler
): number | null {
  let maxAlpha = 0;
  let hadUnknown = false;

  for (let i = 0; i < shapes.length; i += 1) {
    const shape = shapes[i];
    const dx = localX - shape.tx;
    const dy = localY - shape.ty;
    const sx = (shape.d * dx - shape.c * dy) / shape.det;
    const sy = (-shape.b * dx + shape.a * dy) / shape.det;
    const fx = sx + shape.anchorOffsetX;
    const fy = sy + shape.anchorOffsetY;
    if (fx < 0 || fx >= shape.frameWidth || fy < 0 || fy >= shape.frameHeight) {
      continue;
    }

    const raw = sampleAtlasAlpha(
      shape.baseTexture,
      (shape.frameX + fx) * shape.resolution,
      (shape.frameY + fy) * shape.resolution,
      customSampler
    );
    if (raw === null) {
      hadUnknown = true;
      continue;
    }
    const effective = raw * shape.alpha;
    if (effective > maxAlpha) {
      maxAlpha = effective;
      if (maxAlpha >= 255) return 255;
    }
  }

  if (maxAlpha >= ALPHA_HIT_THRESHOLD) return maxAlpha;
  if (hadUnknown) return null;
  return maxAlpha;
}
