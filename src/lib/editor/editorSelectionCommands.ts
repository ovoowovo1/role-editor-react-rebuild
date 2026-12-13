import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import { editDecorations, layerIndex } from './decorationEdits';
import { descendantLayerIdsForGroup } from './groupTree';
import { layerIdsForRole } from './layerOrdering';
import { roundPosition } from './editorTransformUtils';

export function selectedLayerIdsForGroup(role: RoleDocument, groupId: string): string[] {
  const group = role.groups?.find((item) => item.id === groupId);
  if (!group) return [];
  const groupIds = new Set(descendantLayerIdsForGroup(role.groups ?? [], group.id));
  // Start from the complete role order so HEAD is included only when it is
  // actually a member of this group. Calling layerIdsForRole on a filtered
  // decoration list would reinsert HEAD for every group.
  return layerIdsForRole(role).filter((id) => groupIds.has(id));
}

function applyPartialPatch(item: DecorationLayer, patch: Partial<DecorationLayer>): DecorationLayer {
  for (const key of Object.keys(patch) as (keyof DecorationLayer)[]) {
    if (item[key] !== patch[key]) {
      return { ...item, ...patch };
    }
  }
  return item;
}

function patchDecoration(current: RoleDocument, id: string, patch: Partial<DecorationLayer>): RoleDocument {
  return editDecorations(current, [id], (item) => applyPartialPatch(item, patch));
}

export function patchDecorationForSelectionDrag(
  current: RoleDocument,
  id: string,
  patch: Partial<DecorationLayer>,
  selectedIds: string[]
): RoleDocument {
  const selectedDecoIds = selectedIds.filter((itemId) => itemId !== HEAD_LAYER_ID);
  const selectedDecoIdSet = new Set(selectedDecoIds);
  const shouldMoveSelection =
    selectedDecoIds.length > 1 &&
    selectedDecoIdSet.has(id) &&
    (typeof patch.x === 'number' || typeof patch.y === 'number');

  if (!shouldMoveSelection) return patchDecoration(current, id, patch);

  const idx = layerIndex(current.decorations).get(id);
  const dragged = idx !== undefined ? current.decorations[idx] : undefined;
  if (!dragged) return patchDecoration(current, id, patch);

  const dx = typeof patch.x === 'number' ? patch.x - dragged.x : 0;
  const dy = typeof patch.y === 'number' ? patch.y - dragged.y : 0;
  const hasDx = Math.abs(dx) > Number.EPSILON;
  const hasDy = Math.abs(dy) > Number.EPSILON;

  return editDecorations(current, selectedDecoIdSet, (item) => {
    if (item.id === id) return applyPartialPatch(item, patch);
    if (!hasDx && !hasDy) return item;
    const nextPatch: Partial<DecorationLayer> = {};
    if (hasDx) nextPatch.x = roundPosition(item.x + dx);
    if (hasDy) nextPatch.y = roundPosition(item.y + dy);
    return applyPartialPatch(item, nextPatch);
  });
}
