import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { rememberDecorationTransforms } from './decorationEdits';
import { syncGroups, touch } from './editorRoleUtils';
import {
  descendantLayerIdsForGroup,
  descendantLayerIdsFromIndex,
  directParentGroup,
  groupForLayer,
  membersForGroup,
  withGroupMembers
} from './groupTree';

export function makeGroupMap(groups: DecorationGroup[]): Map<string, DecorationGroup> {
  const map = new Map<string, DecorationGroup>();
  groups.forEach((group) => membersForGroup(group).forEach((member) => {
    if (member.type === 'layer') map.set(member.id, group);
  }));
  return map;
}

/**
 * Returns a stable key for group topology changes while ignoring presentation
 * fields such as name, visibility, and collapsed state.
 */
export function groupMembershipSignature(groups: DecorationGroup[]): string {
  return JSON.stringify(
    groups.map((group) => [
      group.id,
      membersForGroup(group).map((member) => [member.type, member.id])
    ])
  );
}

export function groupForItem(groups: DecorationGroup[], itemId: string): DecorationGroup | undefined {
  return groupForLayer(groups, itemId);
}

export function ungroupedSelectedIds(role: RoleDocument, selectedIds: string[]): string[] {
  const groupMap = makeGroupMap(role.groups ?? []);
  const selected = new Set(selectedIds);
  return role.decorations.filter((item) => selected.has(item.id) && !groupMap.has(item.id)).map((item) => item.id);
}

export type GroupMetadataUpdate =
  | { type: 'rename'; groupId: string; name: string };

export type GroupRoleUpdate = GroupMetadataUpdate | { type: 'set-visibility'; groupId: string; visible: boolean };

/** Shared by ordinary and HEAD-inclusive visibility; apply only to a fresh draft. */
export function applyGroupVisibilityToDraft(
  draft: RoleDocument,
  groupId: string,
  visible: boolean
): ReadonlySet<string> | null {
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
    const current = firstById.get(pending.pop()!);
    if (!current) continue;
    for (const member of membersForGroup(current)) {
      if (member.type !== 'group' || groupIds.has(member.id)) continue;
      groupIds.add(member.id);
      pending.push(member.id);
    }
  }

  draft.groups = groups.map((item) => (groupIds.has(item.id) && item.visible !== visible ? { ...item, visible } : item));
  let nextDecorations: DecorationLayer[] | undefined;
  const changedIndices: number[] = [];
  for (let index = 0; index < draft.decorations.length; index += 1) {
    const item = draft.decorations[index];
    if (layerIds.has(item.id) && item.visible !== visible) {
      nextDecorations ??= draft.decorations.slice();
      nextDecorations[index] = { ...item, visible };
      changedIndices.push(index);
    }
  }
  if (nextDecorations) {
    rememberDecorationTransforms(draft.decorations, nextDecorations, changedIndices);
    draft.decorations = nextDecorations;
  }
  return layerIds;
}

export function setGroupVisibleInRole(current: RoleDocument, groupId: string, visible: boolean): void {
  applyGroupVisibilityToDraft(current, groupId, visible);
}

export function applyBaseGroupVisibilityUpdate(role: RoleDocument, groupId: string, visible: boolean): RoleDocument {
  const draft: RoleDocument = { ...role };
  setGroupVisibleInRole(draft, groupId, visible);
  return syncGroups(touch(draft));
}

export function roleWithUngrouped(role: RoleDocument, groupId: string): RoleDocument {
  const groups = role.groups ?? [];
  const group = groups.find((item) => item.id === groupId);
  if (!group) return role;
  const itemIds = new Set(descendantLayerIdsForGroup(groups, group.id));
  const groupMembers = membersForGroup(group);
  const parent = directParentGroup(groups, { type: 'group', id: groupId });
  const nextGroups = groups
    .filter((item) => item.id !== groupId)
    .map((item) => {
      if (parent && item.id === parent.id) {
        const members = membersForGroup(item).flatMap((member) =>
          member.type === 'group' && member.id === groupId ? groupMembers : [member]
        );
        return withGroupMembers(item, members, groups);
      }
      return item;
    });
  let nextDecorations: DecorationLayer[] | undefined;
  const changedIndices: number[] = [];
  for (let index = 0; index < role.decorations.length; index += 1) {
    const item = role.decorations[index];
    if (itemIds.has(item.id) && !item.visible) {
      nextDecorations ??= role.decorations.slice();
      nextDecorations[index] = { ...item, visible: true };
      changedIndices.push(index);
    }
  }
  if (nextDecorations) {
    rememberDecorationTransforms(role.decorations, nextDecorations, changedIndices);
  }
  return syncGroups(
    touch({
      ...role,
      groups: nextGroups,
      decorations: nextDecorations ?? role.decorations
    })
  );
}
