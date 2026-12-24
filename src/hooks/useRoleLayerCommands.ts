import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type { RoleDocument } from '../types/role';
import { roleWithMovedSelectedToBoundary } from '../lib/editor/editorDecorationMutations';
import { rememberDraggedLayer } from '../lib/editor/ungroupCommandIntent';
import { parseLayerDragTarget } from '../lib/editor/layerOrdering';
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
}

export function useRoleLayerCommands({
  roleRef,
  collapsedGroupIdsRef,
  selectedDecorationIds,
  selectedLayerIds,
  commitRole,
  commitRolePreservingSelection
}: UseRoleLayerCommandsOptions) {
  const reorderDecorations = useCallback(
    (activeRowId: string, overRowId: string, options: LayerReorderOptions = {}) => {
      if (activeRowId === overRowId) return;
      const active = parseLayerDragTarget(activeRowId);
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

      const headNextRole = reorderIncludingHead(roleRef.current, activeRowId, overRowId, selectedLayerIds, resolvedOptions);
      if (headNextRole) {
        commitDrag(headNextRole);
        return;
      }

      const baseNextRole = reorderBaseEditorLayersImmutable(
        roleRef.current,
        activeRowId,
        overRowId,
        selectedDecorationIds,
        resolvedOptions
      );
      if (baseNextRole) commitDrag(baseNextRole);
    },
    [collapsedGroupIdsRef, commitRole, roleRef, selectedDecorationIds, selectedLayerIds]
  );

  const moveSelectedToBoundary = useCallback(
    (boundary: 'top' | 'bottom') => {
      if (!selectedDecorationIds.length) return;
      const moved = roleWithMovedSelectedToBoundary(roleRef.current, selectedDecorationIds, boundary);
      if (moved === roleRef.current) return;
      commitRolePreservingSelection(syncGroups(touch(moved)));
    },
    [commitRolePreservingSelection, roleRef, selectedDecorationIds]
  );

  return {
    reorderDecorations,
    moveSelectedToBoundary
  };
}
