import type { Container } from 'pixi.js';
import { HEAD_LAYER_ID } from '../../constants/layers';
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

const DEFAULT_CELL_SIZE = 32;
const MAX_COVERED_CELLS_PER_ENTRY = 64;
const FALLBACK_HALF_EXTENT = 8;
const DET_EPSILON = 1e-12;

const RING_1_OFFSETS: readonly (readonly [number, number])[] = [
  [0.5, 0],
  [-0.5, 0],
  [0, 0.5],
  [0, -0.5]
];

const DIAG = Math.SQRT1_2;
const RING_2_OFFSETS: readonly (readonly [number, number])[] = [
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

export interface DecorationHitIndex {
  pending?: Map<string, { x: number; y: number }>;
  cellSize: number;
  rows: Map<number, Map<number, DecorationHitEntry[]>>;
  wideEntries: DecorationHitEntry[];
  entriesById: Map<string, DecorationHitEntry>;
  headOrderIndex: number;
}

export interface StageHeadOccluder {
  containsOpaquePoint(x: number, y: number, alphaSampler?: AlphaSampler): boolean;
}

export interface DecorationHitTestOptions {
  toleranceRadius?: number;
  headOccluder?: StageHeadOccluder | null;
  alphaSampler?: AlphaSampler;
  /** Currently selected decoration IDs whose tight oriented bounds (+ glow padding) block lower decorations. */
  selectedIds?: readonly string[];
  /** Extra disguiseRoot-local padding around selected decorations' tight oriented bounds (matching 4px selection glow). */
  selectedBoundsPadding?: number;
}

interface CachedDisplayShape {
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

export function createHeadOccluder(
  headLayerClip: Container | null | undefined,
  disguiseRoot: Container
): StageHeadOccluder | null {
  if (!headLayerClip || headLayerClip.visible === false || headLayerClip.alpha <= 0) {
    return null;
  }
  const shapes = extractContainerSpriteShapes(headLayerClip);
  if (!shapes.length) return null;

  const localBounds = computeShapesTightLocalBounds(shapes);
  if (!localBounds) return null;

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
      return alpha !== null && alpha >= ALPHA_HIT_THRESHOLD;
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

function cells(index: DecorationHitIndex, entry: DecorationHitEntry) {
  const minCellX = Math.floor(entry.minX / index.cellSize);
  const maxCellX = Math.floor(entry.maxX / index.cellSize);
  const minCellY = Math.floor(entry.minY / index.cellSize);
  const maxCellY = Math.floor(entry.maxY / index.cellSize);
  const coveredCells = (maxCellX - minCellX + 1) * (maxCellY - minCellY + 1);

  if (
    coveredCells > MAX_COVERED_CELLS_PER_ENTRY ||
    !Number.isSafeInteger(minCellX) ||
    !Number.isSafeInteger(maxCellX) ||
    !Number.isSafeInteger(minCellY) ||
    !Number.isSafeInteger(maxCellY)
  ) {
    return null;
  }
  return { minCellX, maxCellX, minCellY, maxCellY };
}

// Delay grid maintenance until a hit test. Compact each affected bucket once,
// including when thousands of dragged items share the same cell.
export function flushTranslations(index: DecorationHitIndex): void {
  const pending = index.pending;
  if (!pending?.size) return;
  const touched = new Map<DecorationHitEntry[], [number, number] | null>();
  const moved = new Set<DecorationHitEntry>();
  for (const [id, { x, y }] of pending) {
    const entry = index.entriesById.get(id);
    if (!entry || (entry.tx === x && entry.ty === y)) continue;
    const old = cells(index, entry);
    const dx = x - entry.tx, dy = y - entry.ty;
    entry.minX += dx;
    entry.maxX += dx;
    entry.minY += dy;
    entry.maxY += dy;
    entry.tx = x;
    entry.ty = y;
    const next = cells(index, entry);
    if (old?.minCellX === next?.minCellX && old?.maxCellX === next?.maxCellX
      && old?.minCellY === next?.minCellY && old?.maxCellY === next?.maxCellY) continue;
    moved.add(entry);
    if (!old) touched.set(index.wideEntries, null);
    else for (let row = old.minCellY; row <= old.maxCellY; row++) {
      const buckets = index.rows.get(row)!;
      for (let col = old.minCellX; col <= old.maxCellX; col++) touched.set(buckets.get(col)!, [row, col]);
    }
  }
  for (const [bucket, cell] of touched) {
    let size = 0;
    for (const item of bucket) if (!moved.has(item)) bucket[size++] = item;
    bucket.length = size;
    if (!size && cell) {
      const row = index.rows.get(cell[0])!;
      row.delete(cell[1]);
      if (!row.size) index.rows.delete(cell[0]);
    }
  }
  for (const entry of moved) insertEntry(index, entry);
  pending.clear();
}

function insertEntry(index: DecorationHitIndex, entry: DecorationHitEntry): void {
  index.entriesById.set(entry.id, entry);
  const range = cells(index, entry);
  if (!range) {
    index.wideEntries.push(entry);
    return;
  }

  const { minCellX, maxCellX, minCellY, maxCellY } = range;
  for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
    let row = index.rows.get(cellY);
    if (!row) {
      row = new Map();
      index.rows.set(cellY, row);
    }
    for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
      const bucket = row.get(cellX);
      if (bucket) bucket.push(entry);
      else row.set(cellX, [entry]);
    }
  }
}

export function buildDecorationHitIndex(
  decorations: readonly DecorationLayer[],
  decoDisplays: ReadonlyMap<string, DecoDisplayRecord>,
  layerOrder?: readonly string[],
  cellSize = DEFAULT_CELL_SIZE
): DecorationHitIndex {
  const orderById = new Map<string, number>();
  const hasExplicitOrder = Boolean(layerOrder?.length);
  if (layerOrder?.length) {
    for (let i = 0; i < layerOrder.length; i += 1) {
      orderById.set(layerOrder[i], i);
    }
  }

  const headOrderIndex = hasExplicitOrder
    ? (orderById.get(HEAD_LAYER_ID) ?? -Infinity)
    : -Infinity;

  const index: DecorationHitIndex = {
    cellSize: Math.max(1, cellSize),
    rows: new Map(),
    wideEntries: [],
    entriesById: new Map(),
    headOrderIndex
  };

  const sharedShapeCache = new Map<string, CachedDisplayShape>();

  for (let i = 0; i < decorations.length; i += 1) {
    const deco = decorations[i];
    const record = decoDisplays.get(deco.id);
    if (!record) continue;
    // Canonical decoration array is top-first when no explicit layerOrder exists.
    const fallbackOrder = decorations.length - 1 - i;
    const orderIndex = orderById.get(deco.id) ?? fallbackOrder;
    const entry = createDecorationHitEntry(deco, record, orderIndex, sharedShapeCache);
    if (entry) insertEntry(index, entry);
  }

  return index;
}

function entryContainsOrientedPoint(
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

function entryBlocksAsSelected(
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

function entryHitsPoint(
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

function collectPointCandidates(
  index: DecorationHitIndex,
  x: number,
  y: number
): DecorationHitEntry[] {
  const candidates: DecorationHitEntry[] = [];
  const cellX = Math.floor(x / index.cellSize);
  const cellY = Math.floor(y / index.cellSize);
  const bucket = index.rows.get(cellY)?.get(cellX);
  if (bucket) {
    for (let i = 0; i < bucket.length; i += 1) {
      const entry = bucket[i];
      if (x >= entry.minX && x <= entry.maxX && y >= entry.minY && y <= entry.maxY) {
        candidates.push(entry);
      }
    }
  }
  for (let i = 0; i < index.wideEntries.length; i += 1) {
    const entry = index.wideEntries[i];
    if (x >= entry.minX && x <= entry.maxX && y >= entry.minY && y <= entry.maxY) {
      candidates.push(entry);
    }
  }
  if (candidates.length > 1) {
    candidates.sort((a, b) => b.orderIndex - a.orderIndex);
  }
  return candidates;
}

function collectBoxCandidates(
  index: DecorationHitIndex,
  left: number,
  top: number,
  right: number,
  bottom: number,
  minOrderIndex: number
): DecorationHitEntry[] {
  const minCellX = Math.floor(left / index.cellSize);
  const maxCellX = Math.floor(right / index.cellSize);
  const minCellY = Math.floor(top / index.cellSize);
  const maxCellY = Math.floor(bottom / index.cellSize);

  const seen = new Set<string>();
  const candidates: DecorationHitEntry[] = [];

  for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
    const row = index.rows.get(cellY);
    if (!row) continue;
    for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
      const bucket = row.get(cellX);
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i += 1) {
        const entry = bucket[i];
        if (entry.orderIndex < minOrderIndex || seen.has(entry.id)) continue;
        if (entry.maxX < left || entry.minX > right || entry.maxY < top || entry.minY > bottom) continue;
        seen.add(entry.id);
        candidates.push(entry);
      }
    }
  }

  for (let i = 0; i < index.wideEntries.length; i += 1) {
    const entry = index.wideEntries[i];
    if (entry.orderIndex < minOrderIndex || seen.has(entry.id)) continue;
    if (entry.maxX < left || entry.minX > right || entry.maxY < top || entry.minY > bottom) continue;
    seen.add(entry.id);
    candidates.push(entry);
  }

  if (candidates.length > 1) {
    candidates.sort((a, b) => b.orderIndex - a.orderIndex);
  }
  return candidates;
}

function findRingHit(
  candidates: readonly DecorationHitEntry[],
  x: number,
  y: number,
  radius: number,
  offsets: readonly (readonly [number, number])[],
  headOrderIndex: number,
  headOccluder: StageHeadOccluder | null | undefined,
  alphaSampler: AlphaSampler | undefined
): string | null {
  for (let i = 0; i < candidates.length; i += 1) {
    const entry = candidates[i];
    const behindHead = Boolean(headOccluder && entry.orderIndex < headOrderIndex);
    for (let j = 0; j < offsets.length; j += 1) {
      const sx = x + offsets[j][0] * radius;
      const sy = y + offsets[j][1] * radius;
      if (!entryHitsPoint(entry, sx, sy, alphaSampler)) continue;
      if (behindHead && headOccluder!.containsOpaquePoint(sx, sy, alphaSampler)) continue;
      return entry.id;
    }
  }
  return null;
}

/**
 * Returns the topmost visible decoration ID at `(x, y)` in `disguiseRoot`
 * local coordinates, or `null` if no decoration is under the point.
 *
 * Pass 1 checks exact pixel alpha (respecting head layer occlusion).
 * Pass 2 (optional `toleranceRadius`) checks nearby pixels only when Pass 1 misses.
 */
export function hitTestDecorationAt(
  index: DecorationHitIndex | null | undefined,
  x: number,
  y: number,
  options?: DecorationHitTestOptions
): string | null {
  if (!index || !Number.isFinite(x) || !Number.isFinite(y)) return null;

  const headOccluder = options?.headOccluder;
  const alphaSampler = options?.alphaSampler;
  let headOccludedAtCenter: boolean | null = null;

  const checkHeadAtCenter = (): boolean => {
    if (!headOccluder) return false;
    if (headOccludedAtCenter === null) {
      headOccludedAtCenter = headOccluder.containsOpaquePoint(x, y, alphaSampler);
    }
    return headOccludedAtCenter;
  };

  // Resolve topmost selected decoration whose tight oriented bounds (+ glow padding) cover (x, y).
  // Lower decorations underneath it are blocked so clicks/hovers inside a selected deco never fall through.
  const selectedIds = options?.selectedIds;
  const selectedPad = options?.selectedBoundsPadding ?? 0;
  let blockingSelected: DecorationHitEntry | null = null;
  if (selectedIds?.length) {
    for (let i = 0; i < selectedIds.length; i += 1) {
      const entry = index.entriesById.get(selectedIds[i]);
      if (!entry) continue;
      if (blockingSelected && entry.orderIndex <= blockingSelected.orderIndex) continue;
      if (!entryBlocksAsSelected(entry, x, y, selectedPad, alphaSampler)) continue;
      if (headOccluder && entry.orderIndex < index.headOrderIndex && checkHeadAtCenter()) continue;
      blockingSelected = entry;
    }
  }

  // Pass 1: exact pixel hit in top-to-bottom painter order.
  const candidates = collectPointCandidates(index, x, y);
  for (let i = 0; i < candidates.length; i += 1) {
    const entry = candidates[i];
    if (headOccluder && entry.orderIndex < index.headOrderIndex && checkHeadAtCenter()) {
      break;
    }
    if (blockingSelected && entry.orderIndex < blockingSelected.orderIndex) {
      return blockingSelected.id;
    }
    if (entryHitsPoint(entry, x, y, alphaSampler)) {
      return entry.id;
    }
  }

  if (blockingSelected) {
    return blockingSelected.id;
  }

  // Pass 2: small screen-space forgiveness radius when clicking in empty space near thin/tiny decos.
  const radius = options?.toleranceRadius ?? 0;
  if (!Number.isFinite(radius) || radius <= 0) return null;

  const minOrder = headOccluder && checkHeadAtCenter() ? index.headOrderIndex : -Infinity;
  const nearby = collectBoxCandidates(index, x - radius, y - radius, x + radius, y + radius, minOrder);
  if (!nearby.length) return null;

  const ring1Hit = findRingHit(
    nearby,
    x,
    y,
    radius,
    RING_1_OFFSETS,
    index.headOrderIndex,
    headOccluder,
    alphaSampler
  );
  if (ring1Hit) return ring1Hit;

  return findRingHit(
    nearby,
    x,
    y,
    radius,
    RING_2_OFFSETS,
    index.headOrderIndex,
    headOccluder,
    alphaSampler
  );
}

/**
 * Returns all visible decoration IDs whose bounds intersect the given
 * `disguiseRoot`-local rectangle.
 */
export function hitTestDecorationsInRect(
  index: DecorationHitIndex | null | undefined,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): string[] {
  if (!index) return [];
  const left = Math.min(minX, maxX);
  const right = Math.max(minX, maxX);
  const top = Math.min(minY, maxY);
  const bottom = Math.max(minY, maxY);
  if (!Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(top) || !Number.isFinite(bottom)) {
    return [];
  }

  const minCellX = Math.floor(left / index.cellSize);
  const maxCellX = Math.floor(right / index.cellSize);
  const minCellY = Math.floor(top / index.cellSize);
  const maxCellY = Math.floor(bottom / index.cellSize);

  const matched = new Map<string, number>();

  for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
    const row = index.rows.get(cellY);
    if (!row) continue;
    for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
      const bucket = row.get(cellX);
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i += 1) {
        const entry = bucket[i];
        if (matched.has(entry.id)) continue;
        if (entry.maxX < left || entry.minX > right || entry.maxY < top || entry.minY > bottom) continue;
        matched.set(entry.id, entry.orderIndex);
      }
    }
  }

  for (let i = 0; i < index.wideEntries.length; i += 1) {
    const entry = index.wideEntries[i];
    if (matched.has(entry.id)) continue;
    if (entry.maxX < left || entry.minX > right || entry.maxY < top || entry.minY > bottom) continue;
    matched.set(entry.id, entry.orderIndex);
  }

  return Array.from(matched.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);
}
