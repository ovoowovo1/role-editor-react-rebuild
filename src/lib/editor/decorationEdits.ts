import type { DecorationLayer, RoleDocument } from '../../types/role';
import { updateDecorationArray } from './persistentDecorationArray';

// Role arrays are immutable. Only point edits share this ID index, never
// structural operations such as layer reorder, insertion or deletion.
const indexes = new WeakMap<DecorationLayer[], ReadonlyMap<string, number>>();
const roleEdits = new WeakMap<RoleDocument, WeakMap<RoleDocument, readonly number[]>>();
const edits = new WeakMap<readonly DecorationLayer[], WeakMap<readonly DecorationLayer[], readonly number[]>>();

export function rememberDecorationTransforms(before: DecorationLayer[], after: DecorationLayer[], changes: readonly number[]) {
  if (before === after) return;
  const index = indexes.get(before);
  if (index && before.length === after.length && changes.every(i => before[i].id === after[i].id)) {
    indexes.set(after, index);
  }
  edits.set(after, new WeakMap([[before, changes]]));
}

export function decorationTransformsBetween(before: readonly DecorationLayer[], after: readonly DecorationLayer[]) {
  return edits.get(after)?.get(before) ?? edits.get(before)?.get(after);
}

export function cachedLayerIndex(items: DecorationLayer[]): ReadonlyMap<string, number> | undefined {
  return indexes.get(items);
}

export function layerIndex(items: DecorationLayer[]) {
  let index = indexes.get(items);
  if (!index) {
    const built = new Map<string, number>();
    items.forEach((layer, i) => { built.set(layer.id, i); });
    index = built;
    indexes.set(items, index);
  }
  return index;
}

export function applyPartialDecorationPatch(
  layer: DecorationLayer,
  patch: Partial<DecorationLayer>
): DecorationLayer {
  for (const key of Object.keys(patch) as (keyof DecorationLayer)[]) {
    if (layer[key] !== patch[key]) {
      return { ...layer, ...patch };
    }
  }
  return layer;
}

function finalizeDecorationUpdates(
  items: DecorationLayer[],
  updates: Map<number, DecorationLayer>,
  changed: number[]
): DecorationLayer[] {
  if (updates.size === 0) return items;
  const next = updateDecorationArray(items, updates);
  rememberDecorationTransforms(items, next, changed);
  return next;
}

export function editDecorationArray(
  items: DecorationLayer[],
  ids: Iterable<string>,
  change: (item: DecorationLayer) => DecorationLayer
): DecorationLayer[] {
  const index = layerIndex(items);
  const updates = new Map<number, DecorationLayer>();
  const changed: number[] = [];
  for (const id of ids) {
    const i = index.get(id);
    if (i === undefined || updates.has(i)) continue;
    const previous = items[i];
    const next = change(previous);
    if (next === previous) continue;
    updates.set(i, next);
    changed.push(i);
  }
  return finalizeDecorationUpdates(items, updates, changed);
}

export function editDecorationArrayByPredicate(
  items: DecorationLayer[],
  change: (item: DecorationLayer) => DecorationLayer
): DecorationLayer[] {
  const updates = new Map<number, DecorationLayer>();
  const changed: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const previous = items[i];
    const next = change(previous);
    if (next === previous) continue;
    updates.set(i, next);
    changed.push(i);
  }
  return finalizeDecorationUpdates(items, updates, changed);
}

/** Edit layers matching `ids` via the WeakMap ID index when IDs are unique, falling back cleanly for duplicate legacy IDs. */
export function editDecorationArrayByIds(
  items: DecorationLayer[],
  ids: ReadonlySet<string>,
  change: (item: DecorationLayer) => DecorationLayer
): DecorationLayer[] {
  if (ids.size === 0 || items.length === 0) return items;
  if (layerIndex(items).size === items.length) {
    return editDecorationArray(items, ids, change);
  }
  return editDecorationArrayByPredicate(items, (item) => (ids.has(item.id) ? change(item) : item));
}

export function editDecorations(
  role: RoleDocument,
  ids: Iterable<string>,
  change: (item: DecorationLayer) => DecorationLayer
): RoleDocument {
  const decorations = editDecorationArray(role.decorations, ids, change);
  if (decorations === role.decorations) return role;
  const changed = decorationTransformsBetween(role.decorations, decorations) ?? [];
  const next = { ...role, decorations, updatedAt: new Date().toISOString() };
  roleEdits.set(next, new WeakMap([[role, changed]]));
  return next;
}

// Transform history may reconstruct the BEFORE role from the current one.
export function changedDecorationIndices(before: RoleDocument, after: RoleDocument) {
  return roleEdits.get(after)?.get(before) ?? roleEdits.get(before)?.get(after);
}
