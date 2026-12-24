import { rememberExplicitUngroup } from '../lib/editor/ungroupCommandIntent';
import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type { RoleDocument } from '../types/role';
import {
  roleWithUngrouped,
  type GroupRoleUpdate
} from '../lib/editor/editorGroupMutations';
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
  updateGroupRole(update: GroupRoleUpdate): void;
  toggleGroupCollapsed(groupId: string): void;
  lockedGroupIdsRef?: MutableRefObject<ReadonlySet<string>>;
}

export function useRoleGroupCommands({
  role,
  roleRef,
  selectedLayerIds,
  commitRole,
  commitRolePreservingSelection,
  updateGroupRole,
  toggleGroupCollapsed,
  lockedGroupIdsRef
}: UseRoleGroupCommandsOptions) {
  const groupSelected = useCallback(() => {
    const nextRole = createGroupFromLayerSelection(roleRef.current, selectedLayerIds);
    if (!nextRole) return;
    commitRole(nextRole);
  }, [commitRole, roleRef, selectedLayerIds]);

  const renameGroup = useCallback(
    (groupId: string, name: string) => updateGroupRole({ type: 'rename', groupId, name }),
    [updateGroupRole]
  );

  const toggleGroupVisibility = useCallback(
    (groupId: string) => {
      const group = role.groups?.find((item) => item.id === groupId);
      if (!group) return;
      if (groupContainsHeadLayer(roleRef.current, groupId)) {
        commitRole(setGroupVisibilityIncludingHead(roleRef.current, groupId, group.visible === false));
        return;
      }
      updateGroupRole({ type: 'set-visibility', groupId, visible: group.visible === false });
    },
    [commitRole, role.groups, roleRef, updateGroupRole]
  );

  const ungroup = useCallback(
    (groupId: string) => {
      if (lockedGroupIdsRef?.current.has(groupId)) return;
      const group = role.groups?.find((item) => item.id === groupId);
      if (group && groupContainsHeadLayer(roleRef.current, groupId)) {
        commitRole(rememberExplicitUngroup(ungroupIncludingHead(roleRef.current, groupId), groupId));
        return;
      }
      if (group) commitRolePreservingSelection(rememberExplicitUngroup(roleWithUngrouped(roleRef.current, groupId), groupId));
    },
    [commitRole, commitRolePreservingSelection, lockedGroupIdsRef, role.groups, roleRef]
  );

  return {
    groupSelected,
    toggleGroupCollapsed,
    renameGroup,
    toggleGroupVisibility,
    ungroup
  };
}
