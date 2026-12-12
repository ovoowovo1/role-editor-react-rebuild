import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import {
  commandSelectionIdsForRole
} from '../lib/editor/editorRoleCommands';
import {
  captureDecorationTransforms,
  sameTransformTarget,
} from '../lib/editor/editorTransformUtils';
import type { DecorationTransformTarget, RoleHistoryEntry } from '../lib/editor/editorHistoryTypes';
import type { RoleDocument } from '../types/role';

export function usePendingTransformHistory({
  role,
  roleRef,
  isCollaborating,
  selectedIdsRef,
  recordRoleHistoryEntry,
  restoreSelection
}: {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  isCollaborating?: () => boolean;
  selectedIdsRef: MutableRefObject<string[]>;
  recordRoleHistoryEntry(entry: RoleHistoryEntry): void;
  restoreSelection(ids: string[]): void;
}) {
  const pendingTransformHistoryRef = useRef<{ target: DecorationTransformTarget[]; selectionIds: string[] } | null>(null);
  const pendingTransformFinalizeRef = useRef<number | null>(null);

  const cancelPendingTransformHistory = useCallback(() => {
    pendingTransformHistoryRef.current = null;
    if (pendingTransformFinalizeRef.current !== null) {
      cancelAnimationFrame(pendingTransformFinalizeRef.current);
      pendingTransformFinalizeRef.current = null;
    }
  }, []);

  const finalizePendingTransformHistory = useCallback(
    (targetRole: RoleDocument = roleRef.current) => {
      const pending = pendingTransformHistoryRef.current;
      if (!pending) return;

      const currentTarget = captureDecorationTransforms(targetRole, pending.selectionIds);
      pendingTransformHistoryRef.current = null;

      if (!currentTarget.length || sameTransformTarget(pending.target, currentTarget)) return;
      recordRoleHistoryEntry({
        kind: 'transform',
        target: pending.target,
        selectionIds: pending.selectionIds
      });
      restoreSelection(pending.selectionIds);
    },
    [recordRoleHistoryEntry, restoreSelection, roleRef]
  );

  const schedulePendingTransformFinalize = useCallback(() => {
    if (pendingTransformFinalizeRef.current !== null) {
      cancelAnimationFrame(pendingTransformFinalizeRef.current);
    }
    pendingTransformFinalizeRef.current = requestAnimationFrame(() => {
      pendingTransformFinalizeRef.current = requestAnimationFrame(() => {
        pendingTransformFinalizeRef.current = null;
        finalizePendingTransformHistory(roleRef.current);
      });
    });
  }, [finalizePendingTransformHistory, roleRef]);

  useEffect(() => {
    finalizePendingTransformHistory(role);
  }, [role, finalizePendingTransformHistory]);

  useEffect(
    () => () => {
      if (pendingTransformFinalizeRef.current !== null) {
        cancelAnimationFrame(pendingTransformFinalizeRef.current);
      }
    },
    []
  );

  const withTransformHistory = useCallback(
    (action: () => void, restoreIds = selectedIdsRef.current) => {
      const selectionIds = commandSelectionIdsForRole(roleRef.current, restoreIds, selectedIdsRef.current);
      const beforeTarget = captureDecorationTransforms(roleRef.current, selectionIds);
      if (!beforeTarget.length) {
        action();
        return;
      }

      pendingTransformHistoryRef.current ??= { target: beforeTarget, selectionIds };
      action();
      // Discrete commands update roleRef synchronously. Waiting for a render
      // lets another key or a remote transaction replace the pending delta.
      if (isCollaborating?.()) {
        finalizePendingTransformHistory(roleRef.current);
        return;
      }
      schedulePendingTransformFinalize();
    },
    [finalizePendingTransformHistory, isCollaborating, roleRef, schedulePendingTransformFinalize, selectedIdsRef]
  );

  const queuePendingTransformHistory = useCallback(
    (pending: { target: DecorationTransformTarget[]; selectionIds: string[] }) => {
      pendingTransformHistoryRef.current ??= pending;
      schedulePendingTransformFinalize();
    },
    [schedulePendingTransformFinalize]
  );

  return {
    withTransformHistory,
    queuePendingTransformHistory,
    cancelPendingTransformHistory
  };
}
