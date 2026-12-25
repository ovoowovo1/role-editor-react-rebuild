import { rememberExplicitUngroup } from '../lib/editor/ungroupCommandIntent';
import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type { RoleDocument } from '../types/role';
import {
  roleWithUngrouped,
  type GroupRoleUpdate
} from '../lib/editor/editorGroupMutations';
import { membersForGroup } from '../lib/editor/groupTree';
import { groupContainsLockedDescendant } from '../lib/editor/layerViewState';
import {
  createGroupFromLayerSelection,
  groupContainsHeadLayer,
  setGroupVisibilityIncludingHead,
  ungroupIncludingHead
} from '../lib/editor/headLayerMutations';

interface UseRoleGroupCommandsOptions {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  selectedLayerIds: string[];
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
  commitRolePreservingSelection(nextRole: RoleDocument): void;
  updateGroupRole(update: GroupRoleUpdate): boolean;
  toggleGroupCollapsed(groupId: string): void;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
  lockedGroupIdsRef?: MutableRefObject<ReadonlySet<string>>;
}

export function useRoleGroupCommands({
  role: _role,
  roleRef,
  selectedLayerIds,
  commitRole,
  commitRolePreservingSelection,
  updateGroupRole,
  toggleGroupCollapsed,
  lockedLayerIdsRef,
  lockedGroupIdsRef
}: UseRoleGroupCommandsOptions) {
  const groupSelected = useCallback((): boolean => {
    const lockedLayers = lockedLayerIdsRef?.current;
    const lockedGroups = lockedGroupIdsRef?.current;
    if (lockedLayers?.size && selectedLayerIds.some((id) => lockedLayers.has(id))) {
      return false;
    }
    if (lockedGroups?.size && selectedLayerIds.length) {
      const selectedSet = new Set(selectedLayerIds);
      for (const group of roleRef.current.groups ?? []) {
        if (!lockedGroups.has(group.id)) continue;
        for (const member of membersForGroup(group)) {
          if (member.type === 'layer' && selectedSet.has(member.id)) return false;
        }
      }
    }
    const nextRole = createGroupFromLayerSelection(roleRef.current, selectedLayerIds);
    if (!nextRole) return false;
    commitRole(nextRole);
    return true;
  }, [commitRole, lockedGroupIdsRef, lockedLayerIdsRef, roleRef, selectedLayerIds]);

  const renameGroup = useCallback(
    (groupId: string, name: string): boolean => {
      if (lockedGroupIdsRef?.current.has(groupId)) return false;
      return updateGroupRole({ type: 'rename', groupId, name });
    },
    [lockedGroupIdsRef, updateGroupRole]
  );

  const toggleGroupVisibility = useCallback(
    (groupId: string) => {
      const current = roleRef.current;
      const group = current.groups?.find((item) => item.id === groupId);
      if (!group) return;
      if (groupContainsHeadLayer(current, groupId)) {
        commitRole(setGroupVisibilityIncludingHead(current, groupId, group.visible === false));
        return;
      }
      updateGroupRole({ type: 'set-visibility', groupId, visible: group.visible === false });
    },
    [commitRole, roleRef, updateGroupRole]
  );

  const ungroup = useCallback(
    (groupId: string): boolean => {
      const current = roleRef.current;
      if (lockedGroupIdsRef?.current.has(groupId)) return false;
      if (groupContainsLockedDescendant(current.groups, groupId, lockedLayerIdsRef?.current, lockedGroupIdsRef?.current)) {
        return false;
      }
      const group = current.groups?.find((item) => item.id === groupId);
      if (!group) return false;
      if (groupContainsHeadLayer(current, groupId)) {
        commitRole(rememberExplicitUngroup(ungroupIncludingHead(current, groupId), groupId));
        return true;
      }
      commitRolePreservingSelection(rememberExplicitUngroup(roleWithUngrouped(current, groupId), groupId));
      return true;
    },
    [commitRole, commitRolePreservingSelection, lockedGroupIdsRef, lockedLayerIdsRef, roleRef]
  );

  return {
    groupSelected,
    toggleGroupCollapsed,
    renameGroup,
    toggleGroupVisibility,
    ungroup
  };
}
