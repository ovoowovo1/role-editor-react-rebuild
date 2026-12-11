import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import { commandSelectionIdsForRole } from '../lib/editor/editorRoleCommands';
import { applyTranslateDelta } from '../lib/editor/editorTransformUtils';
import type { RoleDocument } from '../types/role';

export function useRoleDragCommands({
  roleRef,
  setRoleDirect,
  stableSelectedIds,
  selectedIdsRef,
  recordRoleHistoryEntry,
  restoreSelection
}: {
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(next: RoleDocument): void;
  stableSelectedIds: string[];
  selectedIdsRef: MutableRefObject<string[]>;
  recordRoleHistoryEntry(
    entry: { kind: 'translate'; ids: string[]; dx: number; dy: number; selectionIds: string[] },
    explicitDiff?: { before: RoleDocument; after: RoleDocument }
  ): void;
  restoreSelection(ids: string[]): void;
}) {
  const commitDrag = useCallback(
    (draggedIds: readonly string[], dx: number, dy: number) => {
      if (Math.abs(dx) <= Number.EPSILON && Math.abs(dy) <= Number.EPSILON) return;

      const selectionIds = commandSelectionIdsForRole(
        roleRef.current,
        [...draggedIds],
        stableSelectedIds,
        selectedIdsRef.current
      );
      const ids = selectionIds.filter((id) => id !== HEAD_LAYER_ID);
      if (!ids.length) return;

      const beforeRole = roleRef.current;
      const nextRole = applyTranslateDelta(beforeRole, ids, dx, dy);
      if (nextRole === beforeRole) return;

      setRoleDirect(nextRole);
      recordRoleHistoryEntry(
        { kind: 'translate', ids, dx, dy, selectionIds },
        { before: beforeRole, after: nextRole }
      );
      restoreSelection(selectionIds);
    },
    [recordRoleHistoryEntry, restoreSelection, roleRef, selectedIdsRef, setRoleDirect, stableSelectedIds]
  );

  return { commitDrag };
}
