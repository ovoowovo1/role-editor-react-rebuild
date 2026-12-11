import { useCallback, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  applyBaseRoleAppearanceUpdate,
  beginTransientSession,
  commitTransientSession,
  type BaseRoleAppearanceUpdate
} from '../lib/editor/editorRoleCommands';
import {
  applyBaseGroupVisibilityUpdate,
  applyGroupMetadataUpdate,
  type GroupRoleUpdate
} from '../lib/editor/editorGroupMutations';
import { applyTransformUpdate } from '../lib/editor/editorTransformUpdates';
import { cloneRole, syncGroups, touch } from '../lib/editor/editorRoleUtils';
import {
  resolveRoleHistoryRedo,
  resolveRoleHistoryUndo
} from '../lib/editor/editorHistoryCommands';
import {
  createHistoryIdPool,
  makeRoleHistoryEntry
} from '../lib/editor/editorRoleHistoryPatch';
import type { DecorationTransformTarget, HistoryIdPool, RoleHistoryEntry } from '../lib/editor/editorHistoryTypes';
import type { RoleDocument } from '../types/role';
import type { GlobalHistoryController } from './useGlobalHistory';
import { usePendingTransformHistory } from './usePendingTransformHistory';

export interface UseRoleHistoryControllerOptions {
  globalHistory: GlobalHistoryController;
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(nextRole: RoleDocument): void;
  stableSelectedIds: string[];
  selectedIdsRef: MutableRefObject<string[]>;
  setSelectedLayerIds: Dispatch<SetStateAction<string[]>>;
  transientBeforeRef: MutableRefObject<RoleDocument | null>;
  transientTransformBeforeRef: MutableRefObject<DecorationTransformTarget[] | null>;
  transientSelectionBeforeRef: MutableRefObject<string[]>;
  restoreSelection(ids: string[]): void;
}

type RoleUpdater = (current: RoleDocument) => RoleDocument;

export function useRoleHistoryController({
  globalHistory,
  role,
  roleRef,
  setRoleDirect,
  stableSelectedIds,
  selectedIdsRef,
  setSelectedLayerIds,
  transientBeforeRef,
  transientTransformBeforeRef,
  transientSelectionBeforeRef,
  restoreSelection
}: UseRoleHistoryControllerOptions) {
  const historyIdPoolRef = useRef<HistoryIdPool>(createHistoryIdPool());

  const recordRoleHistoryEntry = useCallback(
    (entry: RoleHistoryEntry) => {
      globalHistory.push({ domain: 'role', entry });
    },
    [globalHistory]
  );

  const {
    withTransformHistory,
    queuePendingTransformHistory,
    cancelPendingTransformHistory
  } = usePendingTransformHistory({
    role,
    roleRef,
    selectedIdsRef,
    recordRoleHistoryEntry,
    restoreSelection
  });

  const restoreHistorySelection = useCallback(
    (ids: string[] | undefined) => {
      if (ids === undefined) return;
      selectedIdsRef.current = [];
      setSelectedLayerIds([]);
      restoreSelection(ids);
    },
    [restoreSelection, selectedIdsRef, setSelectedLayerIds]
  );

  const commitRole = useCallback(
    (nextRole: RoleDocument, afterSelectionIds = selectedIdsRef.current) => {
      const entry = makeRoleHistoryEntry(
        roleRef.current,
        nextRole,
        selectedIdsRef.current,
        afterSelectionIds,
        historyIdPoolRef.current
      );
      if (!entry) return;
      recordRoleHistoryEntry(entry);
      setRoleDirect(nextRole);
      restoreHistorySelection(afterSelectionIds);
    },
    [recordRoleHistoryEntry, restoreHistorySelection, roleRef, selectedIdsRef, setRoleDirect]
  );

  const commitRolePreservingSelection = useCallback(
    (nextRole: RoleDocument) => {
      const entry = makeRoleHistoryEntry(
        roleRef.current,
        nextRole,
        undefined,
        undefined,
        historyIdPoolRef.current
      );
      if (!entry) return;
      recordRoleHistoryEntry(entry);
      setRoleDirect(nextRole);
    },
    [recordRoleHistoryEntry, roleRef, setRoleDirect]
  );

  const commitRoleUpdate = useCallback(
    (updater: RoleUpdater, afterSelectionIds = selectedIdsRef.current) => {
      const current = roleRef.current;
      const nextRole = syncGroups(touch(updater(cloneRole(current))));
      commitRole(nextRole, afterSelectionIds);
    },
    [commitRole, roleRef, selectedIdsRef]
  );

  const commitRoleUpdatePreservingSelection = useCallback(
    (updater: RoleUpdater) => {
      const current = roleRef.current;
      const nextRole = syncGroups(touch(updater(cloneRole(current))));
      commitRolePreservingSelection(nextRole);
    },
    [commitRolePreservingSelection, roleRef]
  );

  const applySilentRoleUpdate = useCallback(
    (updater: RoleUpdater) => {
      const current = roleRef.current;
      const nextRole = syncGroups(touch(updater(cloneRole(current))));
      setRoleDirect(nextRole);
    },
    [roleRef, setRoleDirect]
  );

  const applySilentTransformUpdate = useCallback(
    (updater: RoleUpdater) => {
      const current = roleRef.current;
      const nextRole = applyTransformUpdate(current, updater);
      if (nextRole !== current) setRoleDirect(nextRole);
    },
    [roleRef, setRoleDirect]
  );

  const updateBaseRoleAppearance = useCallback(
    (update: BaseRoleAppearanceUpdate) => {
      const nextRole = applyBaseRoleAppearanceUpdate(roleRef.current, update);
      commitRolePreservingSelection(nextRole);
    },
    [commitRolePreservingSelection, roleRef]
  );

  const updateGroupRole = useCallback(
    (update: GroupRoleUpdate) => {
      if (update.type === 'toggle-collapsed') {
        if (!roleRef.current.groups?.some((group) => group.id === update.groupId)) return;
        setRoleDirect(applyGroupMetadataUpdate(roleRef.current, update));
        return;
      }
      const nextRole = update.type === 'set-visibility'
        ? applyBaseGroupVisibilityUpdate(roleRef.current, update.groupId, update.visible)
        : applyGroupMetadataUpdate(roleRef.current, update);
      commitRolePreservingSelection(nextRole);
    },
    [commitRolePreservingSelection, roleRef, setRoleDirect]
  );

  const applyUndoEntry = useCallback(
    (entry: RoleHistoryEntry): RoleHistoryEntry => {
      cancelPendingTransformHistory();
      const result = resolveRoleHistoryUndo(roleRef.current, entry);
      setRoleDirect(result.nextRole);
      restoreHistorySelection(result.restoreSelectionIds);
      return result.inverseEntry;
    },
    [cancelPendingTransformHistory, restoreHistorySelection, roleRef, setRoleDirect]
  );

  const applyRedoEntry = useCallback(
    (entry: RoleHistoryEntry): RoleHistoryEntry => {
      cancelPendingTransformHistory();
      const result = resolveRoleHistoryRedo(roleRef.current, entry);
      setRoleDirect(result.nextRole);
      restoreHistorySelection(result.restoreSelectionIds);
      return result.inverseEntry;
    },
    [cancelPendingTransformHistory, restoreHistorySelection, roleRef, setRoleDirect]
  );

  const undo = useCallback(() => {
    globalHistory.undo((entry) => {
      if (entry.domain !== 'role') return null;
      return { domain: 'role', entry: applyUndoEntry(entry.entry) };
    });
  }, [applyUndoEntry, globalHistory]);

  const redo = useCallback(() => {
    globalHistory.redo((entry) => {
      if (entry.domain !== 'role') return null;
      return { domain: 'role', entry: applyRedoEntry(entry.entry) };
    });
  }, [applyRedoEntry, globalHistory]);

  const clearRedo = useCallback(() => {
    globalHistory.clearRedo();
  }, [globalHistory]);

  const cancelTransient = useCallback(() => {
    transientBeforeRef.current = null;
    transientTransformBeforeRef.current = null;
    transientSelectionBeforeRef.current = [];
    cancelPendingTransformHistory();
  }, [
    cancelPendingTransformHistory,
    transientBeforeRef,
    transientSelectionBeforeRef,
    transientTransformBeforeRef
  ]);

  const importRole = useCallback(
    (nextRole: RoleDocument) => {
      cancelTransient();
      selectedIdsRef.current = [];
      setSelectedLayerIds([]);
      globalHistory.clear();
      setRoleDirect(nextRole);
    },
    [cancelTransient, globalHistory, selectedIdsRef, setRoleDirect, setSelectedLayerIds]
  );

  const beginTransient = useCallback(() => {
    const session = beginTransientSession(roleRef.current, stableSelectedIds, selectedIdsRef.current);
    transientSelectionBeforeRef.current = session.selectionIds;

    if (session.transformBefore) {
      transientBeforeRef.current = null;
      transientTransformBeforeRef.current = session.transformBefore;
      return;
    }

    transientTransformBeforeRef.current = null;
    transientBeforeRef.current = session.roleBefore;
  }, [
    roleRef,
    selectedIdsRef,
    stableSelectedIds,
    transientBeforeRef,
    transientSelectionBeforeRef,
    transientTransformBeforeRef
  ]);

  const commitTransient = useCallback(() => {
    const before = transientBeforeRef.current;
    const transformBefore = transientTransformBeforeRef.current;
    const selectionBefore = transientSelectionBeforeRef.current;
    transientBeforeRef.current = null;
    transientTransformBeforeRef.current = null;
    transientSelectionBeforeRef.current = [];

    const session = commitTransientSession(
      before,
      transformBefore,
      selectionBefore,
      roleRef.current,
      selectedIdsRef.current,
      historyIdPoolRef.current
    );

    if (session.pendingTransform) {
      queuePendingTransformHistory(session.pendingTransform);
      return;
    }

    if (session.historyEntry) {
      recordRoleHistoryEntry(session.historyEntry);
    }
    restoreSelection(session.restoreSelectionIds);
  }, [
    queuePendingTransformHistory,
    recordRoleHistoryEntry,
    restoreSelection,
    roleRef,
    selectedIdsRef,
    transientBeforeRef,
    transientSelectionBeforeRef,
    transientTransformBeforeRef
  ]);

  return {
    canUndo: globalHistory.canUndo,
    canRedo: globalHistory.canRedo,
    setRoleDirect,
    commitRole,
    commitRolePreservingSelection,
    commitRoleUpdate,
    commitRoleUpdatePreservingSelection,
    applySilentRoleUpdate,
    applySilentTransformUpdate,
    updateBaseRoleAppearance,
    updateGroupRole,
    importRole,
    recordRoleHistoryEntry,
    withTransformHistory,
    applyUndoEntry,
    applyRedoEntry,
    undo,
    redo,
    clearRedo,
    beginTransient,
    commitTransient,
    cancelTransient
  };
}
