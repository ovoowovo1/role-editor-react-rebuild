import type { MutableRefObject } from 'react';
import { type GroupRoleUpdate, roleWithUngrouped } from '../lib/editor/editorGroupMutations';
import { createGroupFromLayerSelection, groupContainsHeadLayer, setGroupVisibilityIncludingHead, ungroupIncludingHead } from '../lib/editor/headLayerMutations';
import { groupContainsLockedDescendant } from '../lib/editor/layerViewState';
import { rememberExplicitUngroup } from '../lib/editor/ungroupCommandIntent';
import type { RoleDocument } from '../types/role';
import { useStableController } from './useStableController';

interface UseRoleGroupCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  selectedLayerIds: string[];
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
  commitRolePreservingSelection(nextRole: RoleDocument): void;
  updateGroupRole(update: GroupRoleUpdate): boolean;
  toggleGroupCollapsed(groupId: string): void;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
  lockedGroupIdsRef?: MutableRefObject<ReadonlySet<string>>;
}

export function useRoleGroupCommands(options: UseRoleGroupCommandsOptions) {
  return useStableController(options, get => ({
    groupSelected(): boolean {
      const { lockedLayerIdsRef, selectedLayerIds, roleRef, commitRole } = get();
      const lockedLayers = lockedLayerIdsRef?.current;
      if (lockedLayers?.size && selectedLayerIds.some(id => lockedLayers.has(id))) {
        return false;
      }
      const nextRole = createGroupFromLayerSelection(roleRef.current, selectedLayerIds);
      if (!nextRole) return false;
      commitRole(nextRole);
      return true;
    },
    toggleGroupCollapsed(groupId: string) {
      get().toggleGroupCollapsed(groupId);
    },
    renameGroup(groupId: string, name: string): boolean {
      const { lockedGroupIdsRef, updateGroupRole } = get();
      if (lockedGroupIdsRef?.current.has(groupId)) return false;
      return updateGroupRole({ type: 'rename', groupId, name });
    },
    toggleGroupVisibility(groupId: string) {
      const { roleRef, commitRole, updateGroupRole } = get();
      const current = roleRef.current;
      const group = current.groups?.find(item => item.id === groupId);
      if (!group) return;
      if (groupContainsHeadLayer(current, groupId)) {
        commitRole(setGroupVisibilityIncludingHead(current, groupId, group.visible === false));
        return;
      }
      updateGroupRole({ type: 'set-visibility', groupId, visible: group.visible === false });
    },
    ungroup(groupId: string): boolean {
      const { roleRef, lockedGroupIdsRef, lockedLayerIdsRef, commitRole, commitRolePreservingSelection } = get();
      const current = roleRef.current;
      if (lockedGroupIdsRef?.current.has(groupId)) return false;
      if (groupContainsLockedDescendant(current.groups, groupId, lockedLayerIdsRef?.current, lockedGroupIdsRef?.current)) {
        return false;
      }
      const group = current.groups?.find(item => item.id === groupId);
      if (!group) return false;
      if (groupContainsHeadLayer(current, groupId)) {
        commitRole(rememberExplicitUngroup(ungroupIncludingHead(current, groupId), groupId));
        return true;
      }
      commitRolePreservingSelection(rememberExplicitUngroup(roleWithUngrouped(current, groupId), groupId));
      return true;
    }
  }));
}
