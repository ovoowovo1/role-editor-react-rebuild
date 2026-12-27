import type { BaseTexture, Container } from 'pixi.js';
import type { DecorationLayer } from '../../types/role';
import { displayTransformPatchForDecoration } from '../../lib/stage/characterStageHelpers';
import {
  ALPHA_HIT_THRESHOLD,
  computeShapesTightLocalBounds,
  extractContainerSpriteShapes,
  sampleShapesAlphaAt,
  type AlphaSampler,
  type SpriteHitShape
} from './atlasAlphaMap';
import { directDisplayTransformInRoot } from './sceneGeometry';
import type { DecoDisplayRecord } from './types';

const FALLBACK_HALF_EXTENT = 8;
const DET_EPSILON = 1e-12;

const DIAG = Math.SQRT1_2;
export const RING_1_OFFSETS: readonly (readonly [number, number])[] = [
  [0.5, 0],
  [-0.5, 0],
  [0, 0.5],
  [0, -0.5]
];

export const RING_2_OFFSETS: readonly (readonly [number, number])[] = [
  [1, 0],
  [DIAG, DIAG],
  [0, 1],
  [-DIAG, DIAG],
  [-1, 0],
  [-DIAG, -DIAG],
  [0, -1],
  [DIAG, -DIAG]
];

export interface DecorationHitEntry {
  id: string;
  orderIndex: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  tx: number;
  ty: number;
  a: number;
  b: number;
  c: number;
  d: number;
  det: number;
  localMinX: number;
  localMinY: number;
  localMaxX: number;
  localMaxY: number;
  shapes: readonly SpriteHitShape[] | null;
}

export interface StageHeadOccluder {
  containsOpaquePoint(x: number, y: number, alphaSampler?: AlphaSampler): boolean;
}

export interface CachedDisplayShape {
  shapes: readonly SpriteHitShape[];
  localBounds: {
    localMinX: number;
    localMinY: number;
    localMaxX: number;
    localMaxY: number;
  } | null;
}

function localBoundsForContainer(container: Container): {
  localMinX: number;
  localMinY: number;
  localMaxX: number;
  localMaxY: number;
} {
  const bounds = container.getLocalBounds();
  if (
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
  ) {
    return {
      localMinX: bounds.x,
      localMinY: bounds.y,
      localMaxX: bounds.x + bounds.width,
      localMaxY: bounds.y + bounds.height
    };
  }
  return {
    localMinX: -FALLBACK_HALF_EXTENT,
    localMinY: -FALLBACK_HALF_EXTENT,
    localMaxX: FALLBACK_HALF_EXTENT,
    localMaxY: FALLBACK_HALF_EXTENT
  };
}

interface CachedHeadShapes {
  nodes: readonly unknown[];
  hasUnextractedNodes: boolean;
  invalidBaseTextures: readonly BaseTexture[];
  shapes: readonly SpriteHitShape[];
  localBounds: {
    localMinX: number;
    localMinY: number;
    localMaxX: number;
    localMaxY: number;
  } | null;
}

const headShapesCache = new WeakMap<Container, CachedHeadShapes>();

function collectHeadTreeNodes(container: Container, out: unknown[]): void {
  const children = container.children;
  if (!children) return;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    out.push(child);
    if ('children' in child && Array.isArray((child as Container).children) && (child as Container).children.length > 0) {
      collectHeadTreeNodes(child as Container, out);
    }
  }
}

function matchesHeadTreeNodes(container: Container, expected: readonly unknown[]): boolean {
  let cursor = 0;
  const walk = (node: Container): boolean => {
    const children = node.children;
    if (!children) return true;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (cursor >= expected.length || expected[cursor] !== child) return false;
      cursor += 1;
      if ('children' in child && Array.isArray((child as Container).children) && (child as Container).children.length > 0) {
        if (!walk(child as Container)) return false;
      }
    }
    return true;
  };
  return walk(container) && cursor === expected.length;
}

function resolveHeadLayerShapes(headLayerClip: Container): {
  shapes: readonly SpriteHitShape[];
  localBounds: CachedHeadShapes['localBounds'];
} {
  const cached = headShapesCache.get(headLayerClip);
  if (
    cached &&
    matchesHeadTreeNodes(headLayerClip, cached.nodes) &&
    !cached.hasUnextractedNodes &&
    !cached.invalidBaseTextures.some((bt) => bt.valid)
  ) {
    return { shapes: cached.shapes, localBounds: cached.localBounds };
  }

  const shapes = extractContainerSpriteShapes(headLayerClip);
  const localBounds = shapes.length ? computeShapesTightLocalBounds(shapes) : null;
  const nodes: unknown[] = [];
  collectHeadTreeNodes(headLayerClip, nodes);
  const invalidBaseTextures: BaseTexture[] = [];
  for (const shape of shapes) {
    if (shape.baseTexture && !shape.baseTexture.valid) {
      invalidBaseTextures.push(shape.baseTexture);
    }
  }
  const hasUnextractedNodes = shapes.length === 0 && nodes.length > 0;
  headShapesCache.set(headLayerClip, {
    nodes,
    hasUnextractedNodes,
    invalidBaseTextures,
    shapes,
    localBounds
  });
  return { shapes, localBounds };
}

export function invalidateHeadShapesCache(headLayerClip: Container | null | undefined): void {
  if (headLayerClip) {
    headShapesCache.delete(headLayerClip);
  }
}

export function createHeadOccluder(
  headLayerClip: Container | null | undefined,
  disguiseRoot: Container
): StageHeadOccluder | null {
  if (!headLayerClip || headLayerClip.visible === false || headLayerClip.alpha * 255 < ALPHA_HIT_THRESHOLD) {
    return null;
  }
  const { shapes, localBounds } = resolveHeadLayerShapes(headLayerClip);
  if (!shapes.length || !localBounds) return null;

  let matrix = directDisplayTransformInRoot(headLayerClip, disguiseRoot);
  if (!matrix) {
    headLayerClip.transform.updateLocalTransform();
    matrix = headLayerClip.transform.localTransform;
  }
  const { a, b, c, d, tx, ty } = matrix;
  const det = a * d - b * c;
  if (Math.abs(det) <= DET_EPSILON) return null;

  const { localMinX, localMinY, localMaxX, localMaxY } = localBounds;
  const x0 = a * localMinX + c * localMinY + tx;
  const y0 = b * localMinX + d * localMinY + ty;
  const x1 = a * localMaxX + c * localMinY + tx;
  const y1 = b * localMaxX + d * localMinY + ty;
  const x2 = a * localMinX + c * localMaxY + tx;
  const y2 = b * localMinX + d * localMaxY + ty;
  const x3 = a * localMaxX + c * localMaxY + tx;
  const y3 = b * localMaxX + d * localMaxY + ty;

  const minX = Math.min(x0, x1, x2, x3);
  const minY = Math.min(y0, y1, y2, y3);
  const maxX = Math.max(x0, x1, x2, x3);
  const maxY = Math.max(y0, y1, y2, y3);
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return null;
  }

  return {
    containsOpaquePoint(x: number, y: number, alphaSampler?: AlphaSampler): boolean {
      if (x < minX || x > maxX || y < minY || y > maxY) return false;
      const dx = x - tx;
      const dy = y - ty;
      const localX = (d * dx - c * dy) / det;
      const localY = (-b * dx + a * dy) / det;
      if (
        localX < localMinX ||
        localX > localMaxX ||
        localY < localMinY ||
        localY > localMaxY
      ) {
        return false;
      }
      const alpha = sampleShapesAlphaAt(shapes, localX, localY, alphaSampler);
      return alpha !== null && alpha * headLayerClip.alpha >= ALPHA_HIT_THRESHOLD;
    }
  };
}

export function createDecorationHitEntry(
  deco: DecorationLayer,
  record: DecoDisplayRecord,
  orderIndex: number,
  sharedShapeCache?: Map<string, CachedDisplayShape>
): DecorationHitEntry | null {
  if (deco.visible === false || deco.opacity <= 0) return null;

  const patch = displayTransformPatchForDecoration(deco);
  const cos = Math.cos(patch.rotationRadians);
  const sin = Math.sin(patch.rotationRadians);
  const a = cos * patch.scaleX;
  const b = sin * patch.scaleX;
  const c = -sin * patch.scaleY;
  const d = cos * patch.scaleY;
  const det = a * d - b * c;
  if (Math.abs(det) <= DET_EPSILON) return null;

  let shapes: readonly SpriteHitShape[] | null = null;
  let localBounds: {
    localMinX: number;
    localMinY: number;
    localMaxX: number;
    localMaxY: number;
  };

  const hasChildren = Boolean(record.container.children && record.container.children.length > 0);
  const cacheKey = hasChildren && record.displayKey ? record.displayKey : '';
  const cached = cacheKey ? sharedShapeCache?.get(cacheKey) : undefined;
  if (cached) {
    if (!cached.localBounds) return null;
    shapes = cached.shapes.length ? cached.shapes : null;
    localBounds = cached.localBounds;
  } else {
    const extracted = hasChildren ? extractContainerSpriteShapes(record.container) : [];
    if (extracted.length > 0) {
      const tight = computeShapesTightLocalBounds(extracted);
      if (cacheKey) {
        sharedShapeCache?.set(cacheKey, { shapes: extracted, localBounds: tight });
      }
      if (!tight) return null;
      shapes = extracted;
      localBounds = tight;
    } else {
      localBounds = localBoundsForContainer(record.container);
    }
  }

  const { localMinX, localMinY, localMaxX, localMaxY } = localBounds;
  const x0 = a * localMinX + c * localMinY + patch.x;
  const y0 = b * localMinX + d * localMinY + patch.y;
  const x1 = a * localMaxX + c * localMinY + patch.x;
  const y1 = b * localMaxX + d * localMinY + patch.y;
  const x2 = a * localMinX + c * localMaxY + patch.x;
  const y2 = b * localMinX + d * localMaxY + patch.y;
  const x3 = a * localMaxX + c * localMaxY + patch.x;
  const y3 = b * localMaxX + d * localMaxY + patch.y;

  const minX = Math.min(x0, x1, x2, x3);
  const minY = Math.min(y0, y1, y2, y3);
  const maxX = Math.max(x0, x1, x2, x3);
  const maxY = Math.max(y0, y1, y2, y3);
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return null;
  }

  return {
    id: deco.id,
    orderIndex,
    minX,
    minY,
    maxX,
    maxY,
    tx: patch.x,
    ty: patch.y,
    a,
    b,
    c,
    d,
    det,
    localMinX,
    localMinY,
    localMaxX,
    localMaxY,
    shapes
  };
}

export function entryContainsOrientedPoint(
  entry: DecorationHitEntry,
  x: number,
  y: number
): { localX: number; localY: number } | null {
  if (x < entry.minX || x > entry.maxX || y < entry.minY || y > entry.maxY) {
    return null;
  }
  const dx = x - entry.tx;
  const dy = y - entry.ty;
  const localX = (entry.d * dx - entry.c * dy) / entry.det;
  const localY = (-entry.b * dx + entry.a * dy) / entry.det;
  if (
    localX < entry.localMinX ||
    localX > entry.localMaxX ||
    localY < entry.localMinY ||
    localY > entry.localMaxY
  ) {
    return null;
  }
  return { localX, localY };
}

function entryContainsExpandedOrientedPoint(
  entry: DecorationHitEntry,
  x: number,
  y: number,
  padWorld: number
): boolean {
  const pad = Number.isFinite(padWorld) && padWorld > 0 ? padWorld : 0;
  if (
    x < entry.minX - pad ||
    x > entry.maxX + pad ||
    y < entry.minY - pad ||
    y > entry.maxY + pad
  ) {
    return false;
  }
  const dx = x - entry.tx;
  const dy = y - entry.ty;
  const localX = (entry.d * dx - entry.c * dy) / entry.det;
  const localY = (-entry.b * dx + entry.a * dy) / entry.det;
  const padLocalX = pad > 0 ? pad / Math.max(1e-6, Math.hypot(entry.a, entry.b)) : 0;
  const padLocalY = pad > 0 ? pad / Math.max(1e-6, Math.hypot(entry.c, entry.d)) : 0;
  return (
    localX >= entry.localMinX - padLocalX &&
    localX <= entry.localMaxX + padLocalX &&
    localY >= entry.localMinY - padLocalY &&
    localY <= entry.localMaxY + padLocalY
  );
}

function isPointEnclosedInShapes(
  entry: DecorationHitEntry,
  localX: number,
  localY: number,
  alphaSampler?: AlphaSampler
): boolean {
  const shapes = entry.shapes;
  if (!shapes || shapes.length === 0) return true;

  const isOpaque = (lx: number, ly: number): boolean => {
    const alpha = sampleShapesAlphaAt(shapes, lx, ly, alphaSampler);
    return alpha === null || alpha >= ALPHA_HIT_THRESHOLD;
  };

  const spanX = entry.localMaxX - entry.localMinX;
  const stepX = Math.max(1, spanX / 24);
  let hasLeft = false;
  for (let lx = localX - stepX; lx >= entry.localMinX; lx -= stepX) {
    if (isOpaque(lx, localY)) {
      hasLeft = true;
      break;
    }
  }
  if (hasLeft) {
    for (let lx = localX + stepX; lx <= entry.localMaxX; lx += stepX) {
      if (isOpaque(lx, localY)) return true;
    }
  }

  const spanY = entry.localMaxY - entry.localMinY;
  const stepY = Math.max(1, spanY / 24);
  let hasUp = false;
  for (let ly = localY - stepY; ly >= entry.localMinY; ly -= stepY) {
    if (isOpaque(localX, ly)) {
      hasUp = true;
      break;
    }
  }
  if (hasUp) {
    for (let ly = localY + stepY; ly <= entry.localMaxY; ly += stepY) {
      if (isOpaque(localX, ly)) return true;
    }
  }

  return false;
}

export function entryHitsPoint(
  entry: DecorationHitEntry,
  x: number,
  y: number,
  alphaSampler?: AlphaSampler
): boolean {
  const local = entryContainsOrientedPoint(entry, x, y);
  if (!local) return false;
  if (!entry.shapes || entry.shapes.length === 0) return true;
  const alpha = sampleShapesAlphaAt(entry.shapes, local.localX, local.localY, alphaSampler);
  return alpha === null ? true : alpha >= ALPHA_HIT_THRESHOLD;
}

export function entryBlocksAsSelected(
  entry: DecorationHitEntry,
  x: number,
  y: number,
  padWorld: number,
  alphaSampler?: AlphaSampler
): boolean {
  if (!entryContainsExpandedOrientedPoint(entry, x, y, padWorld)) return false;
  if (!entry.shapes || entry.shapes.length === 0) return true;
  if (entryHitsPoint(entry, x, y, alphaSampler)) return true;

  const pad = Number.isFinite(padWorld) && padWorld > 0 ? padWorld : 0;
  if (pad > 0) {
    for (let i = 0; i < RING_1_OFFSETS.length; i += 1) {
      if (entryHitsPoint(entry, x + RING_1_OFFSETS[i][0] * pad, y + RING_1_OFFSETS[i][1] * pad, alphaSampler)) {
        return true;
      }
    }
    for (let i = 0; i < RING_2_OFFSETS.length; i += 1) {
      if (entryHitsPoint(entry, x + RING_2_OFFSETS[i][0] * pad, y + RING_2_OFFSETS[i][1] * pad, alphaSampler)) {
        return true;
      }
    }
  }

  const local = entryContainsOrientedPoint(entry, x, y);
  if (!local) return false;
  return isPointEnclosedInShapes(entry, local.localX, local.localY, alphaSampler);
}
