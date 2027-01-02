import {
  compareOrderKeys,
  generateLayerInsertKey,
  generateNKeysBetween,
  MAX_DENSE_MEMBER_BATCH,
  tryDenseLayerBoundedBatch,
  tryDenseLayerEdgeBatch,
  UnsplittableFractionalBoundsError
} from '../fractionalIndex';

// A longest increasing subsequence of original positions identifies the
// entries that stayed put in the local edit, independent of remote moves.
export function computeAnchorIndices(targetOrder: string[], original: Map<string, number>): Set<number> {
  const candidates: Array<{ targetIndex: number; rank: number }> = [];
  targetOrder.forEach((id, targetIndex) => {
    const rank = original.get(id);
    if (rank !== undefined) candidates.push({ targetIndex, rank });
  });
  if (!candidates.length) return new Set();

  const tailIndices: number[] = [];
  const prevIndex = new Int32Array(candidates.length).fill(-1);

  for (let i = 0; i < candidates.length; i += 1) {
    let lo = 0;
    let hi = tailIndices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candidates[tailIndices[mid]].rank < candidates[i].rank) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevIndex[i] = tailIndices[lo - 1];
    tailIndices[lo] = i;
  }

  const anchors = new Set<number>();
  let cursor = tailIndices[tailIndices.length - 1];
  while (cursor !== undefined && cursor >= 0) {
    anchors.add(candidates[cursor].targetIndex);
    cursor = prevIndex[cursor];
  }
  return anchors;
}

/**
 * Computes minimal orderKey assignments for `targetOrder` given existing keys.
 * Returns a Map of ONLY the IDs whose `orderKey` must be written/updated.
 */
export function computeMinimalOrderKeyUpdates(targetOrder: readonly string[], currentKeyById: ReadonlyMap<string, string>): Map<string, string> {
  const updates = new Map<string, string>();
  if (!targetOrder.length) return updates;

  const resolvedKey = (id: string | undefined): string | null => (id === undefined ? null : (updates.get(id) ?? currentKeyById.get(id) ?? null));

  let index = 0;
  while (index < targetOrder.length) {
    if (currentKeyById.has(targetOrder[index])) {
      index++;
      continue;
    }
    let start = index;
    while (index < targetOrder.length && !currentKeyById.has(targetOrder[index])) index++;
    let left = start ? resolvedKey(targetOrder[start - 1]) : null;
    let right = currentKeyById.get(targetOrder[index]) ?? null;
    const advanceToNextAnchor = () => {
      index += 1;
      while (index < targetOrder.length && !currentKeyById.has(targetOrder[index])) index += 1;
      right = currentKeyById.get(targetOrder[index]) ?? null;
    };
    // Concurrent inserts can share a key. Split only the tied run on the
    // right, leaving unrelated anchors (and their undo history) untouched.
    while (left !== null && right === left) {
      advanceToNextAnchor();
    }

    while (true) {
      try {
        const keys = generateNKeysBetween(left, right, index - start);
        keys.forEach((key, i) => {
          updates.set(targetOrder[start + i], key);
        });
        break;
      } catch (error) {
        if (!(error instanceof UnsplittableFractionalBoundsError)) throw error;
        // Expand the local window so adjacent `'0'`/`'00'` bounds rebalance cleanly.
        if (start > 0) {
          start -= 1;
          left = start ? resolvedKey(targetOrder[start - 1]) : null;
        } else if (index < targetOrder.length) {
          advanceToNextAnchor();
        } else {
          throw error;
        }
        while (left !== null && right === left) {
          advanceToNextAnchor();
        }
      }
    }
  }
  return updates;
}

// Return the displaced position only for an exact one-entry rotation.
function singleMovedIndex(before: readonly string[], after: readonly string[]): number {
  let first = 0;
  let last = before.length - 1;
  while (first <= last && before[first] === after[first]) first += 1;
  while (last > first && before[last] === after[last]) last -= 1;
  if (last <= first) return -1;

  // An adjacent swap matches both directions. The ordinary LIS keeps the
  // lower original rank in that tie, so the first new position is moved.
  if (after[first] === before[last]) {
    let index = first + 1;
    while (index <= last && after[index] === before[index - 1]) index += 1;
    if (index > last) return first;
  }
  if (after[last] === before[first]) {
    let index = first;
    while (index < last && after[index] === before[index + 1]) index += 1;
    if (index === last) return last;
  }
  return -1;
}

function currentOrderMatches(order: readonly string[], current: ReadonlyMap<string, string>): boolean {
  let previousKey: string | undefined;
  for (let i = 0; i < order.length; i++) {
    const key = current.get(order[i]);
    if (key === undefined) return false;
    if (previousKey !== undefined && (compareOrderKeys(previousKey, key) || compareOrderKeys(order[i - 1], order[i])) >= 0) return false;
    previousKey = key;
  }
  return true;
}

export type CompactOrder = 'all' | 'bounded' | 'move' | 'edge-batch' | 'member-batch';

function denseNewBatchKeys(before: string[], after: string[], current: Map<string, string>, mayUseBounded: boolean) {
  const count = after.length - before.length;
  if (count < 2 || count > (mayUseBounded ? MAX_DENSE_MEMBER_BATCH : 16) || !before.length || current.size !== before.length) return;
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  const left = current.get(after[start - 1]) ?? null;
  const right = current.get(after[start + count]) ?? null;
  if (!mayUseBounded && left !== null && right !== null) return;
  let keys: string[] | undefined;
  try {
    keys = left !== null && right !== null ? tryDenseLayerBoundedBatch(left, right, count) : tryDenseLayerEdgeBatch(left, right, count);
  } catch (error) {
    if (!(error instanceof UnsplittableFractionalBoundsError)) throw error;
  }
  if (!keys || !before.every((id, i) => after[i < start ? i : i + count] === id) || !currentOrderMatches(before, current)) return;
  const additions = after.slice(start, start + count);
  if (new Set(additions).size !== count || additions.some(id => current.has(id))) return;
  return new Map(additions.map((id, i) => [id, keys[i]]));
}

// Only a local insertion or move needs new keys. Stale snapshots can still
// contain remote deletions and an obsolete order for the surviving entries.
export function localOrderUpdates(
  before: string[],
  after: string[],
  current: Map<string, string>,
  compactSingleOrder?: CompactOrder,
  recordMaintenance?: (id: string) => void
) {
  if (before.length === after.length && before.every((id, i) => id === after[i])) return new Map<string, string>();
  if (compactSingleOrder === 'edge-batch' || compactSingleOrder === 'member-batch') {
    const dense = denseNewBatchKeys(before, after, current, compactSingleOrder === 'member-batch');
    if (dense) return dense;
  }
  const previous = new Set(before);
  // Keep surviving entries and genuinely new insertions. A replayed add
  // already exists in current, so leave its remote position fixed.
  const target = after.filter(id => previous.has(id) === current.has(id));
  const retained = new Set(target);
  const original = before.filter(id => retained.has(id));
  if (original.length === target.length && original.every((id, i) => id === target[i])) {
    return new Map<string, string>();
  }
  // Another client may already have applied this move. Preserve its keys
  // and any inserts between the requested anchors without writing history.
  if (
    target.every((id, i) => {
      if (!current.has(id)) return false;
      if (!i) return true;
      const prev = target[i - 1];
      const prevKey = current.get(prev);
      const currKey = current.get(id);
      if (prevKey === undefined || currKey === undefined) return false;
      return (compareOrderKeys(prevKey, currKey) || compareOrderKeys(prev, id)) < 0;
    })
  )
    return new Map<string, string>();
  // With no missing or remote entries and the same initial key order,
  // a one-entry move is equivalent to keeping all other LIS anchors.
  if (
    compactSingleOrder === 'move' &&
    before.length === target.length &&
    original.length === target.length &&
    retained.size === target.length &&
    current.size === target.length
  ) {
    const index = singleMovedIndex(original, target);
    if (index > 0 && index + 1 < target.length) {
      const left = current.get(target[index - 1]);
      const right = current.get(target[index + 1]);
      if (left !== undefined && right !== undefined && left < right && currentOrderMatches(original, current)) {
        try {
          return new Map([[target[index], generateLayerInsertKey(left, right)]]);
        } catch (error) {
          if (!(error instanceof UnsplittableFractionalBoundsError)) throw error;
        }
      }
    }
  }
  const ranks = new Map(original.map((id, i) => [id, i]));
  const anchors = computeAnchorIndices(target, ranks);
  const fixed = new Map(current);
  const afterAnchor = new Map<string, string[]>();
  const prefix: string[] = [];
  let run = prefix;
  let first: string | undefined;
  target.forEach((id, i) => {
    if (anchors.has(i)) {
      first ??= id;
      run = [];
      afterAnchor.set(id, run);
    } else {
      fixed.delete(id);
      run.push(id);
    }
  });

  // Keep current order, including remote additions. Insert each changed run
  // after its predecessor, or before its successor when it has no predecessor.
  const ordered = [...fixed.keys()].sort((a, b) => compareOrderKeys(fixed.get(a) ?? '', fixed.get(b) ?? '') || compareOrderKeys(a, b));
  const merged: string[] = [];
  for (const id of ordered) {
    if (id === first) merged.push(...prefix);
    merged.push(id);
    const suffix = afterAnchor.get(id);
    if (suffix) merged.push(...suffix);
  }
  if (first === undefined) merged.push(...prefix);
  // Respect existing anchors and peer insertions. A single move must keep
  // every other local ID anchored; tied or unsplittable bounds still go
  // through the ordinary local rebalancer below.
  let compactId: string | undefined;
  if (compactSingleOrder === 'move') {
    if (before.length === target.length && original.length === target.length && anchors.size === target.length - 1) {
      compactId = target.find((_, index) => !anchors.has(index));
    }
  } else if ((compactSingleOrder === 'all' || compactSingleOrder === 'bounded') && original.length + 1 === target.length) {
    const position = target.findIndex(id => !previous.has(id) && !current.has(id));
    if (position >= 0 && original.every((id, i) => id === target[i < position ? i : i + 1])) {
      compactId = target[position];
    }
  }
  if (compactId !== undefined) {
    const index = merged.indexOf(compactId);
    const left = fixed.get(merged[index - 1]) ?? null;
    const right = fixed.get(merged[index + 1]) ?? null;
    if (index >= 0 && left !== right && (compactSingleOrder === 'all' || (left !== null && right !== null))) {
      try {
        return new Map([[compactId, generateLayerInsertKey(left, right)]]);
      } catch (error) {
        if (!(error instanceof UnsplittableFractionalBoundsError)) throw error;
      }
    }
  }
  const updates = computeMinimalOrderKeyUpdates(merged, fixed);
  if (recordMaintenance) for (const id of updates.keys()) if (fixed.has(id)) recordMaintenance(id);
  return updates;
}
