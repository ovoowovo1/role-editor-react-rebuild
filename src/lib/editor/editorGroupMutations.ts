import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { editDecorationArrayByIds } from './decorationEdits';
import { syncGroups, touch } from './editorRoleUtils';
import { descendantLayerIdsForGroup, descendantLayerIdsFromIndex, directParentGroup, groupForLayer, membersForGroup, withGroupMembers } from './groupTree';

export function nextGroupName(role: RoleDocument): string {
  return `Group ${(role.groups ?? []).length + 1}`;
}

export function makeGroupMap(groups: DecorationGroup[]): Map<string, DecorationGroup> {
  const map = new Map<string, DecorationGroup>();
  groups.forEach(group => {
    membersForGroup(group).forEach(member => {
      if (member.type === 'layer') map.set(member.id, group);
    });
  });
  return map;
}

export function groupForItem(groups: DecorationGroup[], itemId: string): DecorationGroup | undefined {
  return groupForLayer(groups, itemId);
}

export function ungroupedSelectedIds(role: RoleDocument, selectedIds: string[]): string[] {
  const groupMap = makeGroupMap(role.groups ?? []);
  const selected = new Set(selectedIds);
  return role.decorations.filter(item => selected.has(item.id) && !groupMap.has(item.id)).map(item => item.id);
}

export type GroupMetadataUpdate = { type: 'rename'; groupId: string; name: string };

export type GroupRoleUpdate = GroupMetadataUpdate | { type: 'set-visibility'; groupId: string; visible: boolean };

/** Shared by ordinary and HEAD-inclusive visibility; apply only to a fresh draft. */
export function applyGroupVisibilityToDraft(draft: RoleDocument, groupId: string, visible: boolean): ReadonlySet<string> | null {
  const groups = draft.groups ?? [];
  const firstById = new Map<string, DecorationGroup>();
  const lastById = new Map<string, DecorationGroup>();
  for (const group of groups) {
    if (!firstById.has(group.id)) firstById.set(group.id, group);
    lastById.set(group.id, group);
  }
  if (!firstById.has(groupId)) return null;

  // Group flags used Array.find (first wins), while member layer IDs used a
  // Map (last wins). Keep both behaviors for duplicate or malformed legacy IDs.
  const layerIds = new Set(descendantLayerIdsFromIndex(lastById, groupId));
  const groupIds = new Set([groupId]);
  const pending = [groupId];
  while (pending.length) {
    const nextId = pending.pop();
    if (!nextId) continue;
    const current = firstById.get(nextId);
    if (!current) continue;
    for (const member of membersForGroup(current)) {
      if (member.type !== 'group' || groupIds.has(member.id)) continue;
      groupIds.add(member.id);
      pending.push(member.id);
    }
  }

  draft.groups = groups.map(item => (groupIds.has(item.id) && item.visible !== visible ? { ...item, visible } : item));
  draft.decorations = editDecorationArrayByIds(draft.decorations, layerIds, item => (item.visible !== visible ? { ...item, visible } : item));
  return layerIds;
}

export function setGroupVisibleInRole(current: RoleDocument, groupId: string, visible: boolean): boolean {
  return applyGroupVisibilityToDraft(current, groupId, visible) !== null;
}

export function applyBaseGroupVisibilityUpdate(role: RoleDocument, groupId: string, visible: boolean): RoleDocument {
  const draft: RoleDocument = { ...role };
  if (!setGroupVisibleInRole(draft, groupId, visible)) return role;
  return syncGroups(touch(draft));
}

export function buildUngroupedRoleDraft(
  role: RoleDocument,
  groupId: string
): { groups: DecorationGroup[]; decorations: DecorationLayer[]; descendantIds: Set<string>; found: boolean } {
  const groups = role.groups ?? [];
  const group = groups.find(item => item.id === groupId);
  const descendantIds = new Set(group ? descendantLayerIdsForGroup(groups, group.id) : []);
  const groupMembers = group ? membersForGroup(group) : [];
  const parent = group ? directParentGroup(groups, { type: 'group', id: groupId }) : undefined;
  const nextGroups = groups
    .filter(item => item.id !== groupId)
    .map(item => {
      if (parent && item.id === parent.id) {
        const members = membersForGroup(item).flatMap(member => (member.type === 'group' && member.id === groupId ? groupMembers : [member]));
        return withGroupMembers(item, members, groups);
      }
      return item;
    });
  const decorations = editDecorationArrayByIds(role.decorations, descendantIds, item => (item.visible === true ? item : { ...item, visible: true }));
  return { groups: nextGroups, decorations, descendantIds, found: Boolean(group) };
}

export function roleWithUngrouped(role: RoleDocument, groupId: string): RoleDocument {
  const draft = buildUngroupedRoleDraft(role, groupId);
  if (!draft.found) return role;
  return syncGroups(
    touch({
      ...role,
      groups: draft.groups,
      decorations: draft.decorations
    })
  );
}
