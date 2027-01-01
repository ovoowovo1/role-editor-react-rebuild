import { useCallback, useMemo } from 'react';
import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import type { RoleDocument } from '../types/role';
import { roleWithMovedSelectedToBoundary } from '../lib/editor/editorDecorationMutations';
import { rememberDraggedLayer } from '../lib/editor/ungroupCommandIntent';
import { parseLayerDragTarget } from '../lib/editor/layerOrdering';
import { groupForLayer } from '../lib/editor/groupTree';
import { groupContainsLockedDescendant } from '../lib/editor/layerViewState';
import { syncGroups, touch } from '../lib/editor/editorRoleUtils';
import { reorderBaseEditorLayersImmutable, type LayerReorderOptions } from '../lib/editor/editorLayerDrag';
import { reorderGroupWithoutUngrouping } from '../lib/editor/editorGroupReorder';
import { reorderIncludingHead } from '../lib/editor/headLayerMutations';

interface UseRoleLayerCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  collapsedGroupIdsRef: MutableRefObject<ReadonlySet<string>>;
  selectedDecorationIds: string[];
  selectedLayerIds: string[];
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
  commitRolePreservingSelection(nextRole: RoleDocument): void;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
  lockedGroupIdsRef?: MutableRefObject<ReadonlySet<string>>;
}

export function useRoleLayerCommands({
  roleRef,
  collapsedGroupIdsRef,
  selectedDecorationIds,
  selectedLayerIds,
  commitRole,
  commitRolePreservingSelection,
  lockedLayerIdsRef,
  lockedGroupIdsRef
}: UseRoleLayerCommandsOptions) {
  const reorderDecorations = useCallback(
    (activeRowId: string, overRowId: string, options: LayerReorderOptions = {}) => {
      if (activeRowId === overRowId) return;
      const lockedLayers = lockedLayerIdsRef?.current;
      const lockedGroups = lockedGroupIdsRef?.current;
      const active = parseLayerDragTarget(activeRowId);
      if (active.kind === 'head' && lockedLayers?.has(HEAD_LAYER_ID)) return;
      if (active.kind === 'item' && lockedLayers?.has(active.id)) return;
      if (active.kind === 'group') {
        if (lockedGroups?.has(active.id)) return;
        if (groupContainsLockedDescendant(roleRef.current.groups, active.id, lockedLayers, lockedGroups)) return;
      }

      if (options.intent === 'join-group' && lockedGroups?.size) {
        if (options.parentGroupId && lockedGroups.has(options.parentGroupId)) return;
        const over = parseLayerDragTarget(overRowId);
        if (over.kind === 'group' && lockedGroups.has(over.id)) return;
        if (over.kind === 'item' || over.kind === 'head') {
          const overLayerId = over.kind === 'head' ? HEAD_LAYER_ID : over.id;
          const overGroup = groupForLayer(roleRef.current.groups ?? [], overLayerId);
          if (overGroup && lockedGroups.has(overGroup.id)) return;
        }
      }

      const unlockedSelectedLayerIds = lockedLayers?.size
        ? selectedLayerIds.filter((id) => !lockedLayers.has(id))
        : selectedLayerIds;
      const unlockedSelectedDecorationIds = lockedLayers?.size
        ? selectedDecorationIds.filter((id) => !lockedLayers.has(id))
        : selectedDecorationIds;

      const commitDrag = (next: RoleDocument) => commitRole(
        active.kind === 'item' ? rememberDraggedLayer(next, active.id) : next
      );
      const resolvedOptions: LayerReorderOptions = {
        ...options,
        collapsedGroupIds: options.collapsedGroupIds ?? collapsedGroupIdsRef.current
      };

      const nextRole = reorderGroupWithoutUngrouping(roleRef.current, activeRowId, overRowId, resolvedOptions);
      if (nextRole) {
        commitDrag(nextRole);
        return;
      }

      const headNextRole = reorderIncludingHead(
        roleRef.current,
        activeRowId,
        overRowId,
        unlockedSelectedLayerIds,
        resolvedOptions
      );
      if (headNextRole) {
        commitDrag(headNextRole);
        return;
      }

      const baseNextRole = reorderBaseEditorLayersImmutable(
        roleRef.current,
        activeRowId,
        overRowId,
        unlockedSelectedDecorationIds,
        resolvedOptions
      );
      if (baseNextRole) commitDrag(baseNextRole);
    },
    [collapsedGroupIdsRef, commitRole, lockedGroupIdsRef, lockedLayerIdsRef, roleRef, selectedDecorationIds, selectedLayerIds]
  );

  const moveSelectedToBoundary = useCallback(
    (boundary: 'top' | 'bottom') => {
      const locked = lockedLayerIdsRef?.current;
      const unlockedIds = locked?.size
        ? selectedDecorationIds.filter((id) => !locked.has(id))
        : selectedDecorationIds;
      if (!unlockedIds.length) return;
      const moved = roleWithMovedSelectedToBoundary(roleRef.current, unlockedIds, boundary);
      if (moved === roleRef.current) return;
      commitRolePreservingSelection(syncGroups(touch(moved)));
    },
    [commitRolePreservingSelection, lockedLayerIdsRef, roleRef, selectedDecorationIds]
  );

  return useMemo(
    () => ({
      reorderDecorations,
      moveSelectedToBoundary
    }),
    [moveSelectedToBoundary, reorderDecorations]
  );
}
