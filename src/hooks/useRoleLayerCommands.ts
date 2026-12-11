import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type { RoleDocument } from '../types/role';
import { moveSelectedToBoundaryInRole } from '../lib/editor/editorDecorationMutations';
import { reorderBaseEditorLayersImmutable, type LayerReorderOptions } from '../lib/editor/editorLayerDrag';
import { reorderGroupWithoutUngrouping } from '../lib/editor/editorGroupReorder';
import { reorderIncludingHead } from '../lib/editor/headLayerMutations';

interface UseRoleLayerCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  collapsedGroupIdsRef: MutableRefObject<ReadonlySet<string>>;
  selectedDecorationIds: string[];
  selectedLayerIds: string[];
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
  commitRoleUpdatePreservingSelection(updater: (current: RoleDocument) => RoleDocument): void;
}

export function useRoleLayerCommands({
  roleRef,
  collapsedGroupIdsRef,
  selectedDecorationIds,
  selectedLayerIds,
  commitRole,
  commitRoleUpdatePreservingSelection
}: UseRoleLayerCommandsOptions) {
  const reorderDecorations = useCallback(
    (activeRowId: string, overRowId: string, options: LayerReorderOptions = {}) => {
      if (activeRowId === overRowId) return;
      const resolvedOptions: LayerReorderOptions = {
        ...options,
        collapsedGroupIds: options.collapsedGroupIds ?? collapsedGroupIdsRef.current
      };

      const nextRole = reorderGroupWithoutUngrouping(roleRef.current, activeRowId, overRowId, resolvedOptions);
      if (nextRole) {
        commitRole(nextRole);
        return;
      }

      const headNextRole = reorderIncludingHead(roleRef.current, activeRowId, overRowId, selectedLayerIds, resolvedOptions);
      if (headNextRole) {
        commitRole(headNextRole);
        return;
      }

      const baseNextRole = reorderBaseEditorLayersImmutable(
        roleRef.current,
        activeRowId,
        overRowId,
        selectedDecorationIds,
        resolvedOptions
      );
      if (baseNextRole) commitRole(baseNextRole);
    },
    [collapsedGroupIdsRef, commitRole, roleRef, selectedDecorationIds, selectedLayerIds]
  );

  const moveSelectedToBoundary = useCallback(
    (boundary: 'top' | 'bottom') => {
      if (!selectedDecorationIds.length) return;
      commitRoleUpdatePreservingSelection((current) => {
        moveSelectedToBoundaryInRole(current, selectedDecorationIds, boundary);
        return current;
      });
    },
    [commitRoleUpdatePreservingSelection, selectedDecorationIds]
  );

  return {
    reorderDecorations,
    moveSelectedToBoundary
  };
}
