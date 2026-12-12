import type { DecorationLayer, RoleDocument } from '../../types/role';

// Role arrays are immutable. Only point edits share this ID index, never
// structural operations such as layer reorder, insertion or deletion.
const indexes = new WeakMap<DecorationLayer[], ReadonlyMap<string, number>>();
const roleEdits = new WeakMap<RoleDocument, WeakMap<RoleDocument, readonly number[]>>();
const edits = new WeakMap<readonly DecorationLayer[], WeakMap<readonly DecorationLayer[], readonly number[]>>();

export function rememberDecorationTransforms(before: DecorationLayer[], after: DecorationLayer[], changes: readonly number[]) {
  if (before === after) return;
  const index = indexes.get(before);
  if (index) indexes.set(after, index);
  edits.set(after, new WeakMap([[before, changes]]));
}

export function decorationTransformsBetween(before: readonly DecorationLayer[], after: readonly DecorationLayer[]) {
  return edits.get(after)?.get(before) ?? edits.get(before)?.get(after);
}

export function layerIndex(items: DecorationLayer[]) {
  let index = indexes.get(items);
  if (!index) {
    const built = new Map<string, number>();
    items.forEach((layer, i) => built.set(layer.id, i));
    index = built;
    indexes.set(items, index);
  }
  return index;
}

export function editDecorations(
  role: RoleDocument,
  ids: Iterable<string>,
  change: (item: DecorationLayer) => DecorationLayer
): RoleDocument {
  const index = layerIndex(role.decorations);
  const changed: number[] = [];
  let decorations: DecorationLayer[] | undefined;
  for (const id of ids) {
    const i = index.get(id);
    if (i === undefined) continue;
    const previous = role.decorations[i];
    const next = change(previous);
    if (next === previous) continue;
    decorations ??= role.decorations.slice();
    decorations[i] = next;
    changed.push(i);
  }
  if (!decorations) return role;
  rememberDecorationTransforms(role.decorations, decorations, changed);
  const next = { ...role, decorations, updatedAt: new Date().toISOString() };
  roleEdits.set(next, new WeakMap([[role, changed]]));
  return next;
}

// Transform history may reconstruct the BEFORE role from the current one.
export function changedDecorationIndices(before: RoleDocument, after: RoleDocument) {
  return roleEdits.get(after)?.get(before) ?? roleEdits.get(before)?.get(after);
}
