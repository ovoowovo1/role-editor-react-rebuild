import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import { commandSelectionIdsForRole } from '../lib/editor/editorRoleCommands';
import type { RoleDocument } from '../types/role';

export function useRoleDragCommands({
  roleRef,
  stableSelectedIds,
  selectedIdsRef,
  commitDirectTranslate
}: {
  roleRef: MutableRefObject<RoleDocument>;
  stableSelectedIds: string[];
  selectedIdsRef: MutableRefObject<string[]>;
  commitDirectTranslate(ids: readonly string[], dx: number, dy: number, selectionIds: string[]): void;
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

      commitDirectTranslate(ids, dx, dy, selectionIds);
    },
    [commitDirectTranslate, roleRef, selectedIdsRef, stableSelectedIds]
  );

  return { commitDrag };
}
