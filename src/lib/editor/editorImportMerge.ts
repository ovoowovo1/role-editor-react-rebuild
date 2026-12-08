import { DEFAULT_POSITION_RANGE, MAX_POSITION_RANGE } from '../../constants/editor';
import type { DecorationGroup, DecorationLayer, EditorClipboardItem, PartOption, RoleDocument } from '../../types/role';
import { createId } from '../math';
import { insertDecorations, type InsertDraftSettings } from './editorInsertSettings';
import { getHeadLayerIndex } from './layerOrdering';
import { shiftHeadLayerForDeletedIndexes, shiftHeadLayerForInsert, syncGroups } from './editorRoleUtils';
import { descendantLayerIdsFromIndex, groupById, membersForGroup, topLevelGroupIds, withGroupMembers } from './groupTree';
import { nextGroupId } from './headLayerMutations';

export function nextGroupName(role: RoleDocument): string {
  return `Group ${(role.groups ?? []).length + 1}`;
}

export function makeCenteredDecoration(option: PartOption): DecorationLayer {
  return {
    id: createId('deco'),
    code: option.code,
    assetId: option.id,
    name: option.label,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    visible: true,
    opacity: 1
  };
}

export function copyDecoration(
  item: DecorationLayer | EditorClipboardItem,
  patch: Partial<DecorationLayer> = {}
): DecorationLayer {
  return { ...item, id: createId('deco'), ...patch };
}

export function remapImportedGroups(
  incoming: RoleDocument,
  idMap: Map<string, string>,
  fallbackName: (group: DecorationGroup) => string
): DecorationGroup[] {
  const groups = incoming.groups ?? [];
  if (!groups.length) return [];
  const groupIdMap = new Map(groups.map((group) => [group.id, nextGroupId()]));
  const incomingGroupsById = groupById(groups);
  return groups
    .map((group): DecorationGroup | null => {
      const members = membersForGroup(group)
        .map((member) => {
          if (member.type === 'group') {
            const mappedGroupId = groupIdMap.get(member.id);
            return mappedGroupId ? { type: 'group' as const, id: mappedGroupId } : null;
          }
          const mappedId = idMap.get(member.id);
          return mappedId ? { type: 'layer' as const, id: mappedId } : null;
        })
        .filter((member): member is NonNullable<typeof member> => member !== null);
      const itemIds = descendantLayerIdsFromIndex(incomingGroupsById, group.id)
        .map((id) => idMap.get(id))
        .filter((id): id is string => Boolean(id));
      if (itemIds.length < 2) return null;
      return {
        id: groupIdMap.get(group.id) ?? nextGroupId(),
        name: group.name || fallbackName(group),
        visible: group.visible !== false,
        collapsed: group.collapsed === true,
        itemIds,
        members
      };
    })
    .filter((group): group is DecorationGroup => group !== null);
}

function wrapImportedGroups(
  baseRole: RoleDocument,
  incoming: RoleDocument,
  copied: DecorationLayer[],
  importedGroups: DecorationGroup[],
  idMap: Map<string, string>
): DecorationGroup | null {
  if (copied.length < 2) return null;

  const topLevelIds = topLevelGroupIds(importedGroups);
  const importedGroupsById = groupById(importedGroups);
  const topLevelGroupByLayerId = new Map<string, string>();
  for (const groupId of topLevelIds) {
    for (const layerId of descendantLayerIdsFromIndex(importedGroupsById, groupId)) {
      topLevelGroupByLayerId.set(layerId, groupId);
    }
  }

  const members: DecorationGroup['members'] = [];
  const addedGroups = new Set<string>();
  for (const item of incoming.decorations) {
    const copiedId = idMap.get(item.id);
    if (!copiedId) continue;
    const groupId = topLevelGroupByLayerId.get(copiedId);
    if (groupId) {
      if (addedGroups.has(groupId)) continue;
      addedGroups.add(groupId);
      members.push({ type: 'group', id: groupId });
      continue;
    }
    members.push({ type: 'layer', id: copiedId });
  }

  if (!members.length) return null;
  return {
    id: nextGroupId(),
    name: incoming.name.trim() || nextGroupName(baseRole),
    itemIds: copied.map((item) => item.id),
    members,
    visible: true,
    collapsed: true
  };
}

export function mergeImportedDecorationsIntoRole(
  role: RoleDocument,
  incoming: RoleDocument,
  settings: InsertDraftSettings
): { role: RoleDocument; copiedIds: string[] } | null {
  const idMap = new Map<string, string>();
  const copied = incoming.decorations.map((item) => {
    const next = copyDecoration(item);
    idMap.set(item.id, next.id);
    return next;
  });
  if (!copied.length) return null;

  const baseRole = insertDecorations(role, copied, settings);
  const importedGroups = remapImportedGroups(incoming, idMap, (group) => group.name);
  const wrapperGroup = wrapImportedGroups(baseRole, incoming, copied, importedGroups, idMap);
  const groups = wrapperGroup
    ? [...(baseRole.groups ?? []), wrapperGroup, ...importedGroups]
    : [...(baseRole.groups ?? []), ...importedGroups];

  return {
    role: syncGroups({
      ...baseRole,
      groups,
      updatedAt: new Date().toISOString()
    }),
    copiedIds: copied.map((item) => item.id)
  };
}

function expandedPositionRangeForDecorations(
  currentRange: number | undefined,
  decorations: readonly DecorationLayer[]
): number | undefined {
  const effectiveCurrent =
    typeof currentRange === 'number' && Number.isFinite(currentRange) && currentRange > 0
      ? currentRange
      : DEFAULT_POSITION_RANGE;
  let maxDist = 0;
  for (const deco of decorations) {
    const dist = Math.hypot(deco.x, deco.y);
    if (Number.isFinite(dist) && dist > maxDist) maxDist = dist;
  }
  if (maxDist <= effectiveCurrent) return currentRange;
  return Math.min(MAX_POSITION_RANGE, Math.ceil(maxDist + 10));
}

export function insertDecorationBatchIntoRole(
  role: RoleDocument,
  decorations: DecorationLayer[],
  groupName: string,
  settings: InsertDraftSettings
): { role: RoleDocument; copiedIds: string[]; groupId: string | null } | null {
  const copied = decorations.map((item) => copyDecoration(item));
  if (!copied.length) return null;

  const baseRole = insertDecorations(role, copied, settings);
  const copiedIds = copied.map((item) => item.id);
  const groups: DecorationGroup[] = [...(baseRole.groups ?? [])];
  let groupId: string | null = null;

  if (copiedIds.length >= 2) {
    groupId = createId('group');
    groups.push({
      id: groupId,
      name: groupName.trim() || nextGroupName(baseRole),
      itemIds: copiedIds,
      members: copiedIds.map((id) => ({ type: 'layer', id })),
      visible: true,
      collapsed: false
    });
  }

  const nextPositionRange = expandedPositionRangeForDecorations(baseRole.positionRange, copied);

  return {
    role: syncGroups({
      ...baseRole,
      ...(nextPositionRange !== baseRole.positionRange ? { positionRange: nextPositionRange } : {}),
      groups,
      updatedAt: new Date().toISOString()
    }),
    copiedIds,
    groupId
  };
}

export function replaceDecorationGroupBatchIntoRole(
  role: RoleDocument,
  replaceGroupId: string | null | undefined,
  decorations: DecorationLayer[],
  groupName: string,
  settings: InsertDraftSettings
): { role: RoleDocument; copiedIds: string[]; groupId: string | null } | null {
  if (!decorations.length) return null;
  const existingGroups = role.groups ?? [];
  const targetGroup = replaceGroupId ? existingGroups.find((group) => group.id === replaceGroupId) : undefined;
  if (!targetGroup) {
    return insertDecorationBatchIntoRole(role, decorations, groupName, settings);
  }

  const groupsById = groupById(existingGroups);
  const removeLayerIds = new Set(descendantLayerIdsFromIndex(groupsById, targetGroup.id));
  const deletedIndexes: number[] = [];
  for (let index = 0; index < role.decorations.length; index += 1) {
    if (removeLayerIds.has(role.decorations[index].id)) {
      deletedIndexes.push(index);
    }
  }
  const insertIndex = deletedIndexes.length > 0 ? deletedIndexes[0] : 0;

  const oldHeadIndex = getHeadLayerIndex(role);
  const remainingDecorations = role.decorations.filter((item) => !removeLayerIds.has(item.id));
  const afterDelete: RoleDocument = {
    ...role,
    decorations: remainingDecorations
  };
  shiftHeadLayerForDeletedIndexes(afterDelete, oldHeadIndex, deletedIndexes);

  const copied = decorations.map((item) => copyDecoration(item));
  const copiedIds = copied.map((item) => item.id);
  const boundedInsertIndex = Math.max(0, Math.min(afterDelete.decorations.length, insertIndex));
  const nextDecorations = [
    ...afterDelete.decorations.slice(0, boundedInsertIndex),
    ...copied,
    ...afterDelete.decorations.slice(boundedInsertIndex)
  ];
  const nextRole: RoleDocument = {
    ...afterDelete,
    decorations: nextDecorations
  };
  shiftHeadLayerForInsert(nextRole, boundedInsertIndex, copied.length);

  const survivingGroups: DecorationGroup[] = existingGroups
    .filter((group) => group.id !== targetGroup.id)
    .map((group) =>
      withGroupMembers(
        group,
        membersForGroup(group).filter((member) =>
          member.type === 'group' ? member.id !== targetGroup.id : !removeLayerIds.has(member.id)
        ),
        existingGroups
      )
    );

  let groupId: string | null = null;
  if (copiedIds.length >= 2) {
    groupId = createId('group');
    survivingGroups.push({
      id: groupId,
      name: groupName.trim() || targetGroup.name || nextGroupName(nextRole),
      itemIds: copiedIds,
      members: copiedIds.map((id) => ({ type: 'layer', id })),
      visible: targetGroup.visible !== false,
      collapsed: targetGroup.collapsed === true
    });
  }

  const nextPositionRange = expandedPositionRangeForDecorations(nextRole.positionRange, copied);

  return {
    role: syncGroups({
      ...nextRole,
      ...(nextPositionRange !== nextRole.positionRange ? { positionRange: nextPositionRange } : {}),
      groups: survivingGroups,
      updatedAt: new Date().toISOString()
    }),
    copiedIds,
    groupId
  };
}
