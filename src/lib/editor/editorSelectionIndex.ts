import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer } from '../../types/role';
import { decorationTransformsBetween } from './decorationEdits';
import { PERSISTENT_VECTOR_THRESHOLD, samePersistentDecorationArray } from './persistentDecorationArray';

export interface DecorationSelectionIndex {
  ids: readonly string[];
  positions: ReadonlyMap<string, number>;
}

// An index describes IDs and positions, not transform values. Keep only the
// latest matching immutable snapshot per live index so structural sharing can
// skip unchanged vector branches, including across skipped render versions.
const indexSnapshots = new WeakMap<DecorationSelectionIndex, readonly DecorationLayer[]>();
const sameId = (left: DecorationLayer, right: DecorationLayer) => left.id === right.id;

export function decorationSelectionIndex(
  decorations: readonly DecorationLayer[], previous?: DecorationSelectionIndex
): DecorationSelectionIndex {
  if (previous && previous.ids.length === decorations.length) {
    const snapshot = decorations.length > PERSISTENT_VECTOR_THRESHOLD ? indexSnapshots.get(previous) : undefined;
    // Direct projection updates can use ordinary arrays. Their exact changed
    // positions cover all edits; still check IDs in case a point edit replaces one.
    const changes = snapshot && decorationTransformsBetween(snapshot, decorations);
    const sameOrder = changes && changes.length < decorations.length / 4
      ? changes.every(position => previous.ids[position] === decorations[position].id)
      : (snapshot && samePersistentDecorationArray(snapshot, decorations, sameId)) ??
        previous.ids.every((id, index) => id === decorations[index].id);
    if (sameOrder) {
      if (decorations.length > PERSISTENT_VECTOR_THRESHOLD) indexSnapshots.set(previous, decorations);
      return previous;
    }
  }
  const ids = decorations.map(layer => layer.id);
  const index = { ids, positions: new Map(ids.map((id, position) => [id, position])) };
  if (decorations.length > PERSISTENT_VECTOR_THRESHOLD) indexSnapshots.set(index, decorations);
  return index;
}

export function retainEqualArray<T>(previous: T[], next: T[]): T[] {
  return previous.length === next.length && previous.every((value, index) => value === next[index]) ? previous : next;
}

export function validIndexedLayerIds(index: DecorationSelectionIndex, ids: string[]): string[] {
  return ids.filter(id => id === HEAD_LAYER_ID || index.positions.has(id));
}

export function stableIndexedSelectionIds(
  index: DecorationSelectionIndex, selected: string[], transientActive: boolean, ...fallbacks: string[][]
): string[] {
  const current = validIndexedLayerIds(index, selected);
  if (current.length || !transientActive) return current;
  return validIndexedLayerIds(index, fallbacks.find(ids => ids.length) ?? []);
}

export function orderedIndexedDecorations(
  decorations: DecorationLayer[], index: DecorationSelectionIndex, ids: string[]
): DecorationLayer[] {
  const selected = new Set(ids);
  if (selected.size > decorations.length / 4) return decorations.filter(layer => selected.has(layer.id));
  return [...selected]
    .map(id => index.positions.get(id))
    .filter((position): position is number => position !== undefined)
    .sort((a, b) => a - b)
    .map(position => decorations[position]);
}
