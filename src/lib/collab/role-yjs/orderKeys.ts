import {
  UnsplittableFractionalBoundsError,
  compareOrderKeys,
  generateNKeysBetween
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
export function computeMinimalOrderKeyUpdates(
  targetOrder: readonly string[],
  currentKeyById: ReadonlyMap<string, string>
): Map<string, string> {
  const updates = new Map<string, string>();
  if (!targetOrder.length) return updates;

  const resolvedKey = (id: string | undefined): string | null =>
    id === undefined ? null : (updates.get(id) ?? currentKeyById.get(id) ?? null);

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
    // Concurrent inserts can share a key. Split only the tied run on the
    // right, leaving unrelated anchors (and their undo history) untouched.
    while (left !== null && right === left) {
      index++;
      while (index < targetOrder.length && !currentKeyById.has(targetOrder[index])) index++;
      right = currentKeyById.get(targetOrder[index]) ?? null;
    }

    while (true) {
      try {
        const keys = generateNKeysBetween(left, right, index - start);
        keys.forEach((key, i) => updates.set(targetOrder[start + i], key));
        break;
      } catch (error) {
        if (!(error instanceof UnsplittableFractionalBoundsError)) throw error;
        // Expand the local window so adjacent `'0'`/`'00'` bounds rebalance cleanly.
        if (start > 0) {
          start -= 1;
          left = start ? resolvedKey(targetOrder[start - 1]) : null;
        } else if (index < targetOrder.length) {
          index += 1;
          right = currentKeyById.get(targetOrder[index]) ?? null;
        } else {
          throw error;
        }
        while (left !== null && right === left) {
          index += 1;
          right = currentKeyById.get(targetOrder[index]) ?? null;
        }
      }
    }
  }
  return updates;
}

// Only a local insertion or move needs new keys. Stale snapshots can still
// contain remote deletions and an obsolete order for the surviving entries.
export function localOrderUpdates(before: string[], after: string[], current: Map<string, string>) {
  if (before.length === after.length && before.every((id, i) => id === after[i])) return new Map<string, string>();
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
  if (target.every((id, i) => {
    if (!current.has(id)) return false;
    if (!i) return true;
    const prev = target[i - 1];
    return (compareOrderKeys(current.get(prev)!, current.get(id)!) || compareOrderKeys(prev, id)) < 0;
  })) return new Map<string, string>();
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
  const ordered = [...fixed.keys()].sort((a, b) =>
    compareOrderKeys(fixed.get(a)!, fixed.get(b)!) || compareOrderKeys(a, b));
  const merged: string[] = [];
  for (const id of ordered) {
    if (id === first) merged.push(...prefix);
    merged.push(id);
    const suffix = afterAnchor.get(id);
    if (suffix) merged.push(...suffix);
  }
  if (first === undefined) merged.push(...prefix);
  return computeMinimalOrderKeyUpdates(merged, fixed);
}
