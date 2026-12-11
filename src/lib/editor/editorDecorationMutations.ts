import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer, EditorClipboardItem, RoleDocument } from '../../types/role';
import { normalizeLayerOrder, syncDecorationsWithLayerOrder } from './layerOrdering';
import { createId, normalizeDegrees } from '../math';
import { membersForGroup, withGroupMembers } from './groupTree';

export function insertAfterSelection(role: RoleDocument, selectedIds: string[]): number {
  if (!selectedIds.length) return 0;
  const selected = new Set(selectedIds);
  // The last matching decoration is the insertion boundary, including when
  // an imported document contains duplicate decoration IDs.
  for (let index = role.decorations.length - 1; index >= 0; index -= 1) {
    if (selected.has(role.decorations[index].id)) return index + 1;
  }
  return 0;
}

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
  for (let index = 0; index < role.decorations.length; index++) {
    const layer = role.decorations[index];
    if (!matches(layer.id)) continue;
    const nextVisible = visible ?? !layer.visible;
    if (nextVisible === layer.visible) continue;
    decorations ??= role.decorations.slice();
    decorations[index] = { ...layer, visible: nextVisible };
  }
  return decorations ? { ...role, decorations } : role;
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

export function deleteDecorationFromRole(current: RoleDocument, id: string): void {
  const previousOrder = normalizeLayerOrder(current.layerOrder, current.decorations);
  current.decorations = current.decorations.filter((item) => item.id !== id);
  current.layerOrder = id === HEAD_LAYER_ID
    ? previousOrder
    : previousOrder.filter((layerId) => layerId !== id);
  current.groups = (current.groups ?? []).map((group) =>
    withGroupMembers(group, membersForGroup(group).filter((member) => member.type === 'group' || member.id !== id), current.groups ?? [])
  );
}

export function roleWithDeletedDecoration(role: RoleDocument, id: string): RoleDocument {
  const next = { ...role };
  deleteDecorationFromRole(next, id);
  return next;
}

export function deleteSelectedFromRole(current: RoleDocument, selectedIds: string[]): void {
  const selected = new Set(selectedIds);
  const previousOrder = normalizeLayerOrder(current.layerOrder, current.decorations);
  current.decorations = current.decorations.filter((item) => !selected.has(item.id));
  current.layerOrder = previousOrder.filter((layerId) => layerId === HEAD_LAYER_ID || !selected.has(layerId));
  current.groups = (current.groups ?? []).map((group) =>
    withGroupMembers(group, membersForGroup(group).filter((member) => member.type === 'group' || !selected.has(member.id)), current.groups ?? [])
  );
}

export function copiedClipboardItems(selectedDecorations: DecorationLayer[]): EditorClipboardItem[] {
  return selectedDecorations.map(({ id: _id, ...rest }) => rest);
}

export function pasteClipboardIntoRole(
  current: RoleDocument,
  clipboard: EditorClipboardItem[],
  selectedIds: string[],
  offset: number
): string[] {
  const previousOrder = normalizeLayerOrder(current.layerOrder, current.decorations);
  const insertOrderIndex = insertAfterSelectionInOrder(previousOrder, selectedIds);
  const pasted = clipboard.map((item) => ({ ...item, id: createId('deco'), x: item.x + offset, y: item.y + offset }));
  const pastedIds = pasted.map((item) => item.id);
  const nextOrder = [
    ...previousOrder.slice(0, insertOrderIndex),
    ...pastedIds,
    ...previousOrder.slice(insertOrderIndex)
  ];
  current.layerOrder = nextOrder;
  current.decorations = syncDecorationsWithLayerOrder([...current.decorations, ...pasted], nextOrder);
  return pastedIds;
}

export function mirrorCopySelectedInRole(current: RoleDocument, selectedIds: string[], axis: 'horizontal' | 'vertical'): string[] {
  const selectedSet = new Set(selectedIds);
  const selected = current.decorations.filter((item) => selectedSet.has(item.id));
  if (!selected.length) return [];
  const previousOrder = normalizeLayerOrder(current.layerOrder, current.decorations);
  const insertOrderIndex = insertAfterSelectionInOrder(previousOrder, selectedIds);
  const mirrored = selected.map((item) => ({
    ...item,
    id: createId('deco'),
    rotation: normalizeDegrees(-item.rotation),
    ...(axis === 'horizontal' ? { x: -item.x, scaleX: -item.scaleX } : { y: -item.y, scaleY: -item.scaleY })
  }));
  const mirroredIds = mirrored.map((item) => item.id);
  const nextOrder = [
    ...previousOrder.slice(0, insertOrderIndex),
    ...mirroredIds,
    ...previousOrder.slice(insertOrderIndex)
  ];
  current.layerOrder = nextOrder;
  current.decorations = syncDecorationsWithLayerOrder([...current.decorations, ...mirrored], nextOrder);
  return mirroredIds;
}

export function moveSelectedToBoundaryInRole(current: RoleDocument, selectedIds: string[], boundary: 'top' | 'bottom'): void {
  const selectedSet = new Set(selectedIds.filter((id) => id !== HEAD_LAYER_ID));
  const previousOrder = normalizeLayerOrder(current.layerOrder, current.decorations);
  const moving = previousOrder.filter((id) => selectedSet.has(id));
  const remaining = previousOrder.filter((id) => !selectedSet.has(id));
  const nextOrder = boundary === 'top' ? [...moving, ...remaining] : [...remaining, ...moving];
  current.layerOrder = nextOrder;
  current.decorations = syncDecorationsWithLayerOrder(current.decorations, nextOrder);
}
