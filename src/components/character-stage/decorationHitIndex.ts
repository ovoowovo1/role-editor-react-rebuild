import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer } from '../../types/role';
import type { AlphaSampler } from './atlasAlphaMap';
import {
  RING_1_OFFSETS,
  RING_2_OFFSETS,
  createDecorationHitEntry,
  createHeadOccluder,
  entryBlocksAsSelected,
  entryHitsPoint,
  type CachedDisplayShape,
  type DecorationHitEntry,
  type StageHeadOccluder
} from './hitShapes';
import type { DecoDisplayRecord } from './types';

export {
  createDecorationHitEntry,
  createHeadOccluder,
  type DecorationHitEntry,
  type StageHeadOccluder
};

const DEFAULT_CELL_SIZE = 32;
const MAX_COVERED_CELLS_PER_ENTRY = 64;
const selectedIdSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();

export interface DecorationHitIndex {
  pending?: Map<string, { x: number; y: number }>;
  cellSize: number;
  rows: Map<number, Map<number, DecorationHitEntry[]>>;
  wideEntries: DecorationHitEntry[];
  entriesById: Map<string, DecorationHitEntry>;
  headOrderIndex: number;
}

export interface DecorationHitTestOptions {
  toleranceRadius?: number;
  headOccluder?: StageHeadOccluder | null;
  alphaSampler?: AlphaSampler;
  /** Currently selected decoration IDs whose tight oriented bounds (+ glow padding) block lower decorations. */
  selectedIds?: readonly string[];
  /** Extra disguiseRoot-local padding around selected decorations' tight oriented bounds (matching 4px selection glow). */
  selectedBoundsPadding?: number;
  /** Decoration IDs excluded from hit testing (e.g. locked layers that should pass clicks through). */
  excludedIds?: ReadonlySet<string>;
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
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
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
  alphaSampler: AlphaSampler | undefined,
  excludedIds?: ReadonlySet<string>
): string | null {
  for (let i = 0; i < candidates.length; i += 1) {
    const entry = candidates[i];
    if (excludedIds?.has(entry.id)) continue;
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
  const excludedIds = options?.excludedIds?.size ? options.excludedIds : undefined;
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
    if (selectedIds.length <= 16) {
      for (let i = 0; i < selectedIds.length; i += 1) {
        const id = selectedIds[i];
        if (excludedIds?.has(id)) continue;
        const entry = index.entriesById.get(id);
        if (!entry) continue;
        if (blockingSelected && entry.orderIndex <= blockingSelected.orderIndex) continue;
        if (!entryBlocksAsSelected(entry, x, y, selectedPad, alphaSampler)) continue;
        if (headOccluder && entry.orderIndex < index.headOrderIndex && checkHeadAtCenter()) continue;
        blockingSelected = entry;
      }
    } else {
      let selectedSet = selectedIdSetCache.get(selectedIds);
      if (!selectedSet) {
        selectedSet = new Set(selectedIds);
        selectedIdSetCache.set(selectedIds, selectedSet);
      }
      const minOrder = headOccluder && checkHeadAtCenter() ? index.headOrderIndex : -Infinity;
      const nearbySelected = collectBoxCandidates(
        index,
        x - selectedPad,
        y - selectedPad,
        x + selectedPad,
        y + selectedPad,
        minOrder
      );
      for (let i = 0; i < nearbySelected.length; i += 1) {
        const entry = nearbySelected[i];
        if (!selectedSet.has(entry.id) || excludedIds?.has(entry.id)) continue;
        if (!entryBlocksAsSelected(entry, x, y, selectedPad, alphaSampler)) continue;
        // collectBoxCandidates is already sorted descending by orderIndex.
        blockingSelected = entry;
        break;
      }
    }
  }

  // Pass 1: exact pixel hit in top-to-bottom painter order.
  const candidates = collectPointCandidates(index, x, y);
  for (let i = 0; i < candidates.length; i += 1) {
    const entry = candidates[i];
    if (excludedIds?.has(entry.id)) continue;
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
    alphaSampler,
    excludedIds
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
    alphaSampler,
    excludedIds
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
  maxY: number,
  excludedIds?: ReadonlySet<string>
): string[] {
  if (!index) return [];
  const left = Math.min(minX, maxX);
  const right = Math.max(minX, maxX);
  const top = Math.min(minY, maxY);
  const bottom = Math.max(minY, maxY);
  if (!Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(top) || !Number.isFinite(bottom)) {
    return [];
  }

  const excluded = excludedIds?.size ? excludedIds : undefined;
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
        if (excluded?.has(entry.id) || matched.has(entry.id)) continue;
        if (entry.maxX < left || entry.minX > right || entry.maxY < top || entry.minY > bottom) continue;
        matched.set(entry.id, entry.orderIndex);
      }
    }
  }

  for (let i = 0; i < index.wideEntries.length; i += 1) {
    const entry = index.wideEntries[i];
    if (excluded?.has(entry.id) || matched.has(entry.id)) continue;
    if (entry.maxX < left || entry.minX > right || entry.maxY < top || entry.minY > bottom) continue;
    matched.set(entry.id, entry.orderIndex);
  }

  return Array.from(matched.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);
}
