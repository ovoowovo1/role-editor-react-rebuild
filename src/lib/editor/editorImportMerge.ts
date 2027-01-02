import { DEFAULT_POSITION_RANGE, MAX_POSITION_RANGE } from '../../constants/editor';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, EditorClipboardItem, PartOption, RoleDocument } from '../../types/role';
import { createId } from '../math';
import { nextGroupName } from './editorGroupMutations';
import { type InsertDraftSettings, insertDecorations } from './editorInsertSettings';
import { syncGroups } from './editorRoleUtils';
import { createGroupTreeIndex, descendantLayerIdsFromIndex, groupById, membersForGroup, topLevelGroupIds } from './groupTree';
import { nextGroupId } from './headLayerMutations';
import { normalizeLayerOrder, syncDecorationsWithLayerOrder } from './layerOrdering';

export { nextGroupName };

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

export function copyDecoration(item: DecorationLayer | EditorClipboardItem, patch: Partial<DecorationLayer> = {}): DecorationLayer {
  return { ...item, id: createId('deco'), ...patch };
}

function remapImportedGroupsWithCollapsed(
  incoming: RoleDocument,
  idMap: Map<string, string>,
  fallbackName: (group: DecorationGroup) => string,
  incomingCollapsedGroupIds?: ReadonlySet<string>
): { groups: DecorationGroup[]; collapsedGroupIds: string[] } {
  const incomingGroups = incoming.groups ?? [];
  if (!incomingGroups.length) return { groups: [], collapsedGroupIds: [] };
  const groupIdMap = new Map(incomingGroups.map(group => [group.id, nextGroupId()]));
  // Count only original layer IDs which will actually be copied. Preserve
  // distinct original IDs even if two map to the same destination ID.
  const eligibleGroups = incomingGroups.map(group => ({
    ...group,
    members: membersForGroup(group).filter(member => (member.type === 'group' ? groupIdMap.has(member.id) : Boolean(idMap.get(member.id))))
  }));
  const eligibleTree = createGroupTreeIndex(eligibleGroups, 2);
  const collapsedGroupIds: string[] = [];
  const groups = eligibleGroups
    .map((group): DecorationGroup | null => {
      const members = group.members
        .map(member => {
          if (member.type === 'group') {
            const mappedGroupId = groupIdMap.get(member.id);
            return mappedGroupId ? { type: 'group' as const, id: mappedGroupId } : null;
          }
          const mappedId = idMap.get(member.id);
          return mappedId ? { type: 'layer' as const, id: mappedId } : null;
        })
        .filter((member): member is NonNullable<typeof member> => member !== null);
      if (eligibleTree.descendantLayerIds(group.id).length < 2) return null;
      const mappedId = groupIdMap.get(group.id) ?? nextGroupId();
      if (incomingCollapsedGroupIds?.has(group.id)) collapsedGroupIds.push(mappedId);
      return {
        id: mappedId,
        name: group.name || fallbackName(group),
        visible: group.visible !== false,
        members
      };
    })
    .filter((group): group is DecorationGroup => group !== null);
  return { groups, collapsedGroupIds };
}

export function remapImportedGroups(incoming: RoleDocument, idMap: Map<string, string>, fallbackName: (group: DecorationGroup) => string): DecorationGroup[] {
  return remapImportedGroupsWithCollapsed(incoming, idMap, fallbackName).groups;
}

function wrapImportedGroups(
  baseRole: RoleDocument,
  incoming: RoleDocument,
  copied: DecorationLayer[],
  importedGroups: DecorationGroup[],
  idMap: Map<string, string>
): { wrapperGroup: DecorationGroup | null; rootCollapsedGroupId: string | null } {
  if (copied.length < 2) return { wrapperGroup: null, rootCollapsedGroupId: null };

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

  if (!members.length) return { wrapperGroup: null, rootCollapsedGroupId: null };
  // If a single imported top-level group already owns every copied decoration,
  // reuse it directly instead of creating a redundant 1:1 outer wrapper group.
  if (members.length === 1 && members[0].type === 'group') {
    return { wrapperGroup: null, rootCollapsedGroupId: members[0].id };
  }
  const wrapperGroup: DecorationGroup = {
    id: nextGroupId(),
    name: incoming.name.trim() || nextGroupName(baseRole),
    members,
    visible: true
  };
  return { wrapperGroup, rootCollapsedGroupId: wrapperGroup.id };
}

export function mergeImportedDecorationsIntoRole(
  role: RoleDocument,
  incoming: RoleDocument,
  settings: InsertDraftSettings,
  incomingCollapsedGroupIds?: ReadonlySet<string>
): { role: RoleDocument; copiedIds: string[]; collapsedGroupIds: string[] } | null {
  const idMap = new Map<string, string>();
  const copied = incoming.decorations.map(item => {
    const next = copyDecoration(item);
    idMap.set(item.id, next.id);
    return next;
  });
  if (!copied.length) return null;

  const baseRole = insertDecorations(role, copied, settings);
  const remapped = remapImportedGroupsWithCollapsed(incoming, idMap, group => group.name, incomingCollapsedGroupIds);
  const importedGroups = remapped.groups;
  const { wrapperGroup, rootCollapsedGroupId } = wrapImportedGroups(baseRole, incoming, copied, importedGroups, idMap);
  const groups = wrapperGroup ? [...(baseRole.groups ?? []), wrapperGroup, ...importedGroups] : [...(baseRole.groups ?? []), ...importedGroups];
  const collapsedGroupIds = rootCollapsedGroupId ? Array.from(new Set([rootCollapsedGroupId, ...remapped.collapsedGroupIds])) : remapped.collapsedGroupIds;

  const incomingRange =
    typeof incoming.positionRange === 'number' && Number.isFinite(incoming.positionRange) && incoming.positionRange > 0
      ? Math.min(MAX_POSITION_RANGE, incoming.positionRange)
      : undefined;
  const rangeBaseline =
    incomingRange !== undefined && (baseRole.positionRange === undefined || incomingRange > baseRole.positionRange) ? incomingRange : baseRole.positionRange;
  const nextPositionRange = expandedPositionRangeForDecorations(rangeBaseline, copied);

  return {
    role: syncGroups({
      ...baseRole,
      ...(nextPositionRange !== baseRole.positionRange ? { positionRange: nextPositionRange } : {}),
      groups,
      updatedAt: new Date().toISOString()
    }),
    copiedIds: copied.map(item => item.id),
    collapsedGroupIds
  };
}

function expandedPositionRangeForDecorations(currentRange: number | undefined, decorations: readonly DecorationLayer[]): number | undefined {
  const effectiveCurrent = typeof currentRange === 'number' && Number.isFinite(currentRange) && currentRange > 0 ? currentRange : DEFAULT_POSITION_RANGE;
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
  const copied = decorations.map(item => copyDecoration(item));
  if (!copied.length) return null;

  const baseRole = insertDecorations(role, copied, settings);
  const copiedIds = copied.map(item => item.id);
  const groups: DecorationGroup[] = [...(baseRole.groups ?? [])];
  let groupId: string | null = null;

  if (copiedIds.length >= 2) {
    groupId = createId('group');
    groups.push({
      id: groupId,
      name: groupName.trim() || nextGroupName(baseRole),
      members: copiedIds.map(id => ({ type: 'layer', id })),
      visible: true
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
  const targetGroup = replaceGroupId ? existingGroups.find(group => group.id === replaceGroupId) : undefined;
  if (!targetGroup) {
    return insertDecorationBatchIntoRole(role, decorations, groupName, settings);
  }

  const groupsById = groupById(existingGroups);
  const removeLayerIds = new Set(descendantLayerIdsFromIndex(groupsById, targetGroup.id));
  const currentOrder = normalizeLayerOrder(role.layerOrder, role.decorations);
  let anchorOrderIndex = -1;
  const remainingOrder: string[] = [];
  for (let index = 0; index < currentOrder.length; index += 1) {
    const id = currentOrder[index];
    if (id !== HEAD_LAYER_ID && removeLayerIds.has(id)) {
      if (anchorOrderIndex < 0) anchorOrderIndex = remainingOrder.length;
      continue;
    }
    remainingOrder.push(id);
  }
  const insertOrderIndex = Math.max(anchorOrderIndex, 0);

  // Group visibility is stored on both the group and its member layers.
  // Replacing a hidden result must not reveal freshly generated layers.
  const visibilityPatch = targetGroup.visible === false ? { visible: false } : undefined;
  const copied = decorations.map(item => copyDecoration(item, visibilityPatch));
  const copiedIds = copied.map(item => item.id);
  const nextLayerOrder = [...remainingOrder.slice(0, insertOrderIndex), ...copiedIds, ...remainingOrder.slice(insertOrderIndex)];
  const remainingDecorations = role.decorations.filter(item => !removeLayerIds.has(item.id));
  const nextDecorations = syncDecorationsWithLayerOrder([...remainingDecorations, ...copied], nextLayerOrder);
  const nextRole: RoleDocument = {
    ...role,
    decorations: nextDecorations,
    layerOrder: nextLayerOrder
  };

  const groupId = copiedIds.length >= 2 ? createId('group') : null;
  const replacementMember: DecorationGroup['members'][number] = groupId ? { type: 'group', id: groupId } : { type: 'layer', id: copiedIds[0] };

  const survivingGroups: DecorationGroup[] = existingGroups
    .filter(group => group.id !== targetGroup.id)
    .map(group => {
      const members: DecorationGroup['members'] = [];
      for (const member of membersForGroup(group)) {
        // Preserve the old direct parent's membership slot, even if the
        // generator now produces one layer rather than a valid group.
        if (member.type === 'group' && member.id === targetGroup.id) members.push(replacementMember);
        else if (member.type !== 'layer' || !removeLayerIds.has(member.id)) members.push(member);
      }
      return { ...group, members };
    });

  if (groupId) {
    survivingGroups.push({
      id: groupId,
      name: groupName.trim() || targetGroup.name || nextGroupName(nextRole),
      members: copiedIds.map(id => ({ type: 'layer', id })),
      visible: targetGroup.visible !== false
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
