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
  applyRoleHistoryPatch,
  createHistoryIdPool,
  makeRoleHistoryEntry
} from '../lib/editor/editorRoleHistoryPatch';
import {
  applyDecorationTransformTarget,
  applyTranslateDelta,
  captureDecorationTransforms,
  sameTransformTarget
} from '../lib/editor/editorTransformUtils';
import type { DecorationTransformTarget, HistoryIdPool, RoleHistoryEntry } from '../lib/editor/editorHistoryTypes';
import type { RoleCollabBridge } from '../types/collab';
import type { RoleDocument } from '../types/role';
import type { GlobalHistoryController } from './useGlobalHistory';
import { usePendingTransformHistory } from './usePendingTransformHistory';

export interface UseRoleHistoryControllerOptions {
  globalHistory: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(nextRole: RoleDocument): void;
  replaceCollapsedGroupIds(ids?: readonly string[]): void;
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
  collabBridge,
  role,
  roleRef,
  setRoleDirect,
  replaceCollapsedGroupIds,
  stableSelectedIds,
  selectedIdsRef,
  setSelectedLayerIds,
  transientBeforeRef,
  transientTransformBeforeRef,
  transientSelectionBeforeRef,
  restoreSelection
}: UseRoleHistoryControllerOptions) {
  const publishTransientTransform = useRef(false);
  const historyIdPoolRef = useRef<HistoryIdPool>(createHistoryIdPool());

  const recordRoleHistoryEntry = useCallback(
    (entry: RoleHistoryEntry, explicitDiff?: { before: RoleDocument; after: RoleDocument }) => {
      if (collabBridge?.isActive()) {
        const after = explicitDiff?.after ?? roleRef.current;
        const before =
          explicitDiff?.before ??
          (entry.kind === 'translate'
            ? applyTranslateDelta(after, entry.ids, -entry.dx, -entry.dy)
            : entry.kind === 'transform'
              ? applyDecorationTransformTarget(after, entry.target)
              : applyRoleHistoryPatch(after, entry.patch, 'before'));
        if (collabBridge.commitDiff(before, after)) {
          globalHistory.push({ domain: 'role-crdt' });
        }
        return;
      }
      globalHistory.push({ domain: 'role', entry });
    },
    [collabBridge, globalHistory, roleRef]
  );

  const {
    withTransformHistory,
    queuePendingTransformHistory,
    cancelPendingTransformHistory
  } = usePendingTransformHistory({
    role,
    roleRef,
    isCollaborating: collabBridge?.isActive,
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
      if (collabBridge?.isActive()) {
        if (!collabBridge.commitDiff(roleRef.current, nextRole)) return;
        globalHistory.push({ domain: 'role-crdt' });
        setRoleDirect(nextRole);
        restoreHistorySelection(afterSelectionIds);
        return;
      }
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
    [collabBridge, globalHistory, recordRoleHistoryEntry, restoreHistorySelection, roleRef, selectedIdsRef, setRoleDirect]
  );

  const commitRolePreservingSelection = useCallback(
    (nextRole: RoleDocument) => {
      if (collabBridge?.isActive()) {
        if (!collabBridge.commitDiff(roleRef.current, nextRole)) return;
        globalHistory.push({ domain: 'role-crdt' });
        setRoleDirect(nextRole);
        return;
      }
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
    [collabBridge, globalHistory, recordRoleHistoryEntry, roleRef, setRoleDirect]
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
      if (nextRole === current) return;
      setRoleDirect(nextRole);
      const before = transientTransformBeforeRef.current;
      if (before && publishTransientTransform.current) {
        collabBridge?.previewTransform?.(before, captureDecorationTransforms(nextRole, transientSelectionBeforeRef.current));
      }
    },
    [collabBridge, roleRef, setRoleDirect, transientSelectionBeforeRef, transientTransformBeforeRef]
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
      const nextRole = update.type === 'set-visibility'
        ? applyBaseGroupVisibilityUpdate(roleRef.current, update.groupId, update.visible)
        : applyGroupMetadataUpdate(roleRef.current, update);
      commitRolePreservingSelection(nextRole);
    },
    [commitRolePreservingSelection, roleRef]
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
      if (entry.domain === 'role-crdt') {
        cancelPendingTransformHistory();
        return collabBridge?.undo() ? entry : null;
      }
      if (entry.domain !== 'role') return null;
      return { domain: 'role', entry: applyUndoEntry(entry.entry) };
    });
  }, [applyUndoEntry, cancelPendingTransformHistory, collabBridge, globalHistory]);

  const redo = useCallback(() => {
    globalHistory.redo((entry) => {
      if (entry.domain === 'role-crdt') {
        cancelPendingTransformHistory();
        return collabBridge?.redo() ? entry : null;
      }
      if (entry.domain !== 'role') return null;
      return { domain: 'role', entry: applyRedoEntry(entry.entry) };
    });
  }, [applyRedoEntry, cancelPendingTransformHistory, collabBridge, globalHistory]);

  const clearRedo = useCallback(() => {
    globalHistory.clearRedo();
  }, [globalHistory]);

  const cancelTransient = useCallback(() => {
    publishTransientTransform.current = false;
    const before = transientTransformBeforeRef.current;
    if (collabBridge?.finishTransformPreview?.(false) === undefined && before) {
      setRoleDirect(applyDecorationTransformTarget(roleRef.current, before));
    }
    transientBeforeRef.current = null;
    transientTransformBeforeRef.current = null;
    transientSelectionBeforeRef.current = [];
    cancelPendingTransformHistory();
  }, [
    cancelPendingTransformHistory,
    collabBridge,
    roleRef,
    setRoleDirect,
    transientBeforeRef,
    transientSelectionBeforeRef,
    transientTransformBeforeRef
  ]);

  const importRole = useCallback(
    (nextRole: RoleDocument, collapsedGroupIds?: readonly string[]) => {
      cancelTransient();
      selectedIdsRef.current = [];
      setSelectedLayerIds([]);
      replaceCollapsedGroupIds(collapsedGroupIds);
      if (collabBridge?.isActive()) {
        collabBridge.replaceDocument(nextRole);
        globalHistory.push({ domain: 'role-crdt' });
        setRoleDirect(nextRole);
        return;
      }
      globalHistory.clear();
      setRoleDirect(nextRole);
    },
    [cancelTransient, collabBridge, globalHistory, replaceCollapsedGroupIds, selectedIdsRef, setRoleDirect, setSelectedLayerIds]
  );

  const beginTransient = useCallback((preview = false) => {
    if (transientBeforeRef.current || transientTransformBeforeRef.current) return;
    if (preview) cancelPendingTransformHistory();
    publishTransientTransform.current = preview;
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
    cancelPendingTransformHistory,
    roleRef,
    selectedIdsRef,
    stableSelectedIds,
    transientBeforeRef,
    transientSelectionBeforeRef,
    transientTransformBeforeRef
  ]);

  const commitTransient = useCallback(() => {
    const wasPreview = publishTransientTransform.current;
    publishTransientTransform.current = false;
    const before = transientBeforeRef.current;
    const transformBefore = transientTransformBeforeRef.current;
    const selectionBefore = transientSelectionBeforeRef.current;
    transientBeforeRef.current = null;
    transientTransformBeforeRef.current = null;
    transientSelectionBeforeRef.current = [];

    const committedPreview = collabBridge?.finishTransformPreview?.(true);
    if (committedPreview !== undefined) {
      if (committedPreview) globalHistory.push({ domain: 'role-crdt' });
      restoreSelection(selectionBefore);
      return;
    }

    const session = commitTransientSession(
      before,
      transformBefore,
      selectionBefore,
      roleRef.current,
      selectedIdsRef.current,
      historyIdPoolRef.current
    );

    if (session.pendingTransform) {
      const currentTarget = captureDecorationTransforms(roleRef.current, session.pendingTransform.selectionIds);
      if (currentTarget.length && !sameTransformTarget(session.pendingTransform.target, currentTarget)) {
        recordRoleHistoryEntry({
          kind: 'transform',
          target: session.pendingTransform.target,
          selectionIds: session.pendingTransform.selectionIds
        });
        restoreSelection(session.pendingTransform.selectionIds);
        return;
      }
      if (!wasPreview) queuePendingTransformHistory(session.pendingTransform);
      return;
    }

    if (session.historyEntry) {
      recordRoleHistoryEntry(session.historyEntry);
    }
    restoreSelection(session.restoreSelectionIds);
  }, [
    collabBridge,
    globalHistory,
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
