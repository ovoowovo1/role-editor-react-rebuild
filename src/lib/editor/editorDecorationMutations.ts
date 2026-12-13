import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer, EditorClipboardItem, RoleDocument } from '../../types/role';
import { rememberDecorationTransforms } from './decorationEdits';
import { normalizeLayerOrder, syncDecorationsWithLayerOrder } from './layerOrdering';
import { createId } from '../math';
import { membersForGroup, withGroupMembers } from './groupTree';

function insertAfterSelectionInOrder(layerOrder: readonly string[], selectedIds: string[]): number {
  if (!selectedIds.length) return 0;
  const selected = new Set(selectedIds);
  for (let index = layerOrder.length - 1; index >= 0; index -= 1) {
    const id = layerOrder[index];
    if (id !== HEAD_LAYER_ID && selected.has(id)) return index + 1;
  }
  return 0;
}

function updateDecorationVisibility(
  role: RoleDocument,
  matches: (id: string) => boolean,
  visible?: boolean
): RoleDocument {
  let decorations: DecorationLayer[] | undefined;
  const changedIndices: number[] = [];
  for (let index = 0; index < role.decorations.length; index++) {
    const layer = role.decorations[index];
    if (!matches(layer.id)) continue;
    const nextVisible = visible ?? !layer.visible;
    if (nextVisible === layer.visible) continue;
    decorations ??= role.decorations.slice();
    decorations[index] = { ...layer, visible: nextVisible };
    changedIndices.push(index);
  }
  if (!decorations) return role;
  rememberDecorationTransforms(role.decorations, decorations, changedIndices);
  return { ...role, decorations };
}

export function roleWithSelectedVisibility(
  role: RoleDocument,
  selectedIds: readonly string[],
  visible: boolean
): RoleDocument {
  if (!selectedIds.length) return role;
  const selected = new Set(selectedIds);
  return updateDecorationVisibility(role, (id) => selected.has(id), visible);
}

export function roleWithToggledDecorationVisibility(role: RoleDocument, id: string): RoleDocument {
  // Preserve toggling all matching entries for legacy input containing duplicate IDs.
  return updateDecorationVisibility(role, (layerId) => layerId === id);
}

export function roleWithDeletedDecoration(role: RoleDocument, id: string): RoleDocument {
  const previousOrder = normalizeLayerOrder(role.layerOrder, role.decorations);
  const decorations = role.decorations.filter((item) => item.id !== id);
  const layerOrder = id === HEAD_LAYER_ID
    ? previousOrder
    : previousOrder.filter((layerId) => layerId !== id);
  const previousGroups = role.groups ?? [];
  let groups: RoleDocument['groups'] = previousGroups;
  let groupsChanged = false;
  if (previousGroups.length) {
    const nextGroups = previousGroups.map((group) => {
      const members = membersForGroup(group);
      const filtered = members.filter((member) => member.type === 'group' || member.id !== id);
      if (filtered.length === members.length) return group;
      groupsChanged = true;
      return withGroupMembers(group, filtered, previousGroups);
    });
    if (groupsChanged) groups = nextGroups;
  }
  if (
    decorations.length === role.decorations.length &&
    layerOrder.length === previousOrder.length &&
    !groupsChanged
  ) {
    return role;
  }
  return {
    ...role,
    decorations,
    layerOrder,
    groups
  };
}

export function copiedClipboardItems(selectedDecorations: DecorationLayer[]): EditorClipboardItem[] {
  return selectedDecorations.map(({ id: _id, ...rest }) => rest);
}

export function roleWithMovedSelectedToBoundary(
  role: RoleDocument,
  selectedIds: string[],
  boundary: 'top' | 'bottom'
): RoleDocument {
  const selectedSet = new Set(selectedIds.filter((id) => id !== HEAD_LAYER_ID));
  if (!selectedSet.size) return role;
  const previousOrder = normalizeLayerOrder(role.layerOrder, role.decorations);
  const moving = previousOrder.filter((id) => selectedSet.has(id));
  if (!moving.length) return role;
  const remaining = previousOrder.filter((id) => !selectedSet.has(id));
  const nextOrder = boundary === 'top' ? [...moving, ...remaining] : [...remaining, ...moving];
  if (
    nextOrder.length === previousOrder.length &&
    nextOrder.every((id, index) => id === previousOrder[index])
  ) {
    return role;
  }
  return {
    ...role,
    layerOrder: nextOrder,
    decorations: syncDecorationsWithLayerOrder(role.decorations, nextOrder)
  };
}

export function roleWithPastedBaseClipboard(
  role: RoleDocument,
  clipboard: EditorClipboardItem[],
  selectedIds: string[],
  offset: number
): { role: RoleDocument; pastedIds: string[] } | null {
  if (!clipboard.length) return null;
  const previousOrder = normalizeLayerOrder(role.layerOrder, role.decorations);
  const insertOrderIndex = insertAfterSelectionInOrder(previousOrder, selectedIds);
  const pasted = clipboard.map((item) => ({
    ...item,
    id: createId('deco'),
    x: item.x + offset,
    y: item.y + offset
  }));
  const pastedIds = pasted.map((item) => item.id);
  const nextOrder = [
    ...previousOrder.slice(0, insertOrderIndex),
    ...pastedIds,
    ...previousOrder.slice(insertOrderIndex)
  ];
  return {
    role: {
      ...role,
      layerOrder: nextOrder,
      decorations: syncDecorationsWithLayerOrder([...role.decorations, ...pasted], nextOrder)
    },
    pastedIds
  };
}
