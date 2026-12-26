import { useCallback, useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  beginTransientSession,
  commandSelectionIdsForRole,
  selectionIdsForCommand,
  selectionIdsToRestoreForRole,
  type BaseRoleAppearanceUpdate
} from '../lib/editor/editorRoleCommands';
import {
  applyBaseGroupVisibilityUpdate,
  type GroupRoleUpdate
} from '../lib/editor/editorGroupMutations';
import { applyTransformUpdate } from '../lib/editor/editorTransformUpdates';
import {
  resolveRoleHistoryRedo,
  resolveRoleHistoryUndo
} from '../lib/editor/editorHistoryCommands';
import {
  createHistoryIdPool,
  createRoleHistoryPatch,
  isDirectYjsPatch
} from '../lib/editor/editorRoleHistoryPatch';
import {
  dispatchGlobalHistoryRedo,
  dispatchGlobalHistoryUndo
} from '../lib/editor/historyDispatcher';
import {
  createRoleTransactionDraft,
  type ActiveRoleTransaction,
  type RoleDraftCommit
} from '../lib/editor/roleTransactionDraft';
import { patchDecorationForSelectionDrag } from '../lib/editor/editorSelectionCommands';
import {
  applyDecorationTransformTarget,
  captureDecorationTransforms,
  removeSelectedDecos
} from '../lib/editor/editorTransformUtils';
import type { HistoryIdPool, RoleHistoryEntry, RoleHistoryPatch } from '../lib/editor/editorHistoryTypes';
import type { RoleCollabBridge } from '../types/collab';
import type { DecorationLayer, RoleDocument } from '../types/role';
import type { GlobalHistoryController } from './useGlobalHistory';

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
  activeRoleTxRef: MutableRefObject<ActiveRoleTransaction | null>;
  restoreSelection(ids: string[]): void;
  cancelPendingRestore?(): void;
}

type RoleUpdater = (current: RoleDocument) => RoleDocument;

let globalTxCounter = 0;
function nextHistoryTxId(): string {
  globalTxCounter += 1;
  return `role-tx-${globalTxCounter}`;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function useRoleHistoryController({
  globalHistory,
  collabBridge,
  roleRef,
  setRoleDirect,
  replaceCollapsedGroupIds,
  stableSelectedIds,
  selectedIdsRef,
  setSelectedLayerIds,
  activeRoleTxRef,
  restoreSelection,
  cancelPendingRestore
}: UseRoleHistoryControllerOptions) {
  const historyIdPoolRef = useRef<HistoryIdPool>(createHistoryIdPool());
  const flushTransientRef = useRef<(shouldRestoreSelection?: boolean) => void>(() => {});

  // Release interned layer/group IDs and discard stale transient transactions
  // whenever the history stack is cleared (e.g., new design, import, or room switch).
  useEffect(
    () =>
      globalHistory.subscribeSync((action) => {
        if (action === 'clear') {
          activeRoleTxRef.current = null;
          historyIdPoolRef.current = createHistoryIdPool();
        }
      }),
    [activeRoleTxRef, globalHistory]
  );

  const restoreHistorySelection = useCallback(
    (ids: string[] | undefined) => {
      if (ids === undefined) return;
      selectedIdsRef.current = [];
      setSelectedLayerIds([]);
      restoreSelection(ids);
    },
    [restoreSelection, selectedIdsRef, setSelectedLayerIds]
  );

  const commitCollabResult = useCallback(
    (
      before: RoleDocument,
      after: RoleDocument,
      selectionBefore?: string[],
      selectionAfter?: string[],
      directPatch?: RoleHistoryPatch
    ): boolean => {
      if (!collabBridge) return false;
      const txId = nextHistoryTxId();
      const written = directPatch && collabBridge.commitPatch
        ? collabBridge.commitPatch(before, after, directPatch, txId)
        : collabBridge.commitDiff(before, after, txId);
      if (!written) return false;
      globalHistory.push(
        selectionBefore === undefined && selectionAfter === undefined
          ? { domain: 'role-crdt', txId }
          : { domain: 'role-crdt', txId, selectionIds: selectionBefore, inverseSelectionIds: selectionAfter ?? selectionBefore }
      );
      return true;
    },
    [collabBridge, globalHistory]
  );

  const commitDraftResult = useCallback(
    (
      committed: RoleDraftCommit,
      selectionBefore?: string[],
      selectionAfter?: string[]
    ): boolean => {
      if (collabBridge?.isActive()) {
        return commitCollabResult(
          committed.before, committed.after, selectionBefore, selectionAfter,
          committed.directYjsEligible ? committed.patch : undefined
        );
      }

      const entry: RoleHistoryEntry =
        selectionBefore === undefined && selectionAfter === undefined
          ? { kind: 'patch', patch: committed.patch }
          : {
              kind: 'patch',
              patch: committed.patch,
              selectionIds: selectionBefore,
              inverseSelectionIds: selectionAfter ?? selectionBefore
            };
      globalHistory.push({ domain: 'role', entry });
      return true;
    },
    [collabBridge, commitCollabResult, globalHistory]
  );

  const publishRoleCommit = useCallback(
    (nextRole: RoleDocument, selectionAfter?: string[]) => {
      cancelPendingRestore?.();
      setRoleDirect(nextRole);
      if (selectionAfter !== undefined) {
        // Publish the new role and its selection in the same React update.
        // Clearing first and restoring on a timer can drop the next shortcut.
        const nextIds = selectionIdsToRestoreForRole(nextRole, selectionAfter);
        selectedIdsRef.current = nextIds;
        setSelectedLayerIds(nextIds);
      }
    },
    [cancelPendingRestore, selectedIdsRef, setRoleDirect, setSelectedLayerIds]
  );

  const commitNextRole = useCallback(
    (nextRole: RoleDocument, selectionAfter?: string[]) => {
      flushTransientRef.current(false);
      const before = roleRef.current;
      const patch = createRoleHistoryPatch(before, nextRole, historyIdPoolRef.current);
      if (!patch) return;
      const committed: RoleDraftCommit = {
        before,
        after: nextRole,
        patch,
        directYjsEligible: isDirectYjsPatch(patch)
      };
      const selectionBefore = selectionAfter === undefined ? undefined : selectedIdsRef.current;
      if (!commitDraftResult(committed, selectionBefore, selectionAfter)) return;
      publishRoleCommit(nextRole, selectionAfter);
    },
    [commitDraftResult, publishRoleCommit, roleRef, selectedIdsRef]
  );

  const commitSelectedDeletion = useCallback(
    (ids: string[]) => {
      flushTransientRef.current(false);
      const before = roleRef.current;
      const after = removeSelectedDecos(before, ids);
      if (!after) return;
      if (!collabBridge?.isActive()) {
        commitNextRole(after, []);
        return;
      }
      // A confirmed deletion always uses the structural CRDT writer. The
      // collaborative history stores only the tagged transaction and selection.
      if (commitCollabResult(before, after, selectedIdsRef.current, [])) publishRoleCommit(after, []);
    },
    [collabBridge, commitCollabResult, commitNextRole, publishRoleCommit, roleRef, selectedIdsRef]
  );

  const commitRole = useCallback(
    (nextRole: RoleDocument, afterSelectionIds = selectedIdsRef.current) => {
      commitNextRole(nextRole, afterSelectionIds);
    },
    [commitNextRole, selectedIdsRef]
  );

  const commitRolePreservingSelection = useCallback(
    (nextRole: RoleDocument) => {
      commitNextRole(nextRole);
    },
    [commitNextRole]
  );

  const commitDirectTranslate = useCallback(
    (ids: readonly string[], dx: number, dy: number, selectionIds: string[]) => {
      flushTransientRef.current(false);
      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      if (!draft.translateDecorations(ids, dx, dy)) return;
      const committed = draft.finalize();
      if (!committed) return;
      if (!commitDraftResult(committed, selectionIds, selectionIds)) return;
      setRoleDirect(committed.after);
      restoreSelection(selectionIds);
    },
    [commitDraftResult, restoreSelection, roleRef, setRoleDirect]
  );

  const commitDirectDecorationPatch = useCallback(
    (
      id: string,
      patch: Partial<DecorationLayer>,
      selectedIds: string[],
      commit: boolean
    ) => {
      if (!commit) {
        const tx = activeRoleTxRef.current;
        if (tx) {
          if (!tx.draft.patchDecorationForSelectionDrag(id, patch, selectedIds)) return;
          setRoleDirect(tx.draft.current);
          return;
        }
        const nextRole = patchDecorationForSelectionDrag(roleRef.current, id, patch, selectedIds);
        if (nextRole !== roleRef.current) setRoleDirect(nextRole);
        return;
      }

      flushTransientRef.current(false);
      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      if (!draft.patchDecorationForSelectionDrag(id, patch, selectedIds)) return;
      const committed = draft.finalize();
      if (!committed) return;
      if (!commitDraftResult(committed, selectedIds, selectedIds)) return;
      publishRoleCommit(committed.after, selectedIds);
    },
    [activeRoleTxRef, commitDraftResult, publishRoleCommit, roleRef, setRoleDirect]
  );

  const commitDirectVisibility = useCallback(
    (ids: readonly string[], visible: boolean) => {
      flushTransientRef.current(false);
      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      if (!draft.setDecorationsVisibility(ids, visible)) return;
      const committed = draft.finalize();
      if (!committed) return;
      if (!commitDraftResult(committed, selectedIdsRef.current, selectedIdsRef.current)) return;
      setRoleDirect(committed.after);
    },
    [commitDraftResult, roleRef, selectedIdsRef, setRoleDirect]
  );

  const commitDirectToggleVisibility = useCallback(
    (id: string) => {
      flushTransientRef.current(false);
      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      if (!draft.toggleDecorationVisibility(id)) return;
      const committed = draft.finalize();
      if (!committed) return;
      if (!commitDraftResult(committed, selectedIdsRef.current, selectedIdsRef.current)) return;
      setRoleDirect(committed.after);
    },
    [commitDraftResult, roleRef, selectedIdsRef, setRoleDirect]
  );

  const applySilentTransformUpdate = useCallback(
    (updater: RoleUpdater) => {
      let tx = activeRoleTxRef.current;
      if (tx) {
        const liveSelection = selectedIdsRef.current;
        if (liveSelection.length > 0 && !sameStringArray(liveSelection, tx.selectionBefore)) {
          const preview = tx.preview;
          flushTransientRef.current(false);
          const session = beginTransientSession(roleRef.current, liveSelection, liveSelection);
          tx = {
            draft: createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current),
            selectionBefore: session.selectionIds,
            preview,
            startedInCollab: Boolean(collabBridge?.isActive()),
            transformTargetsBefore: session.transformBefore
          };
          activeRoleTxRef.current = tx;
        }
        if (!tx.draft.applyTransformUpdater(updater, tx.selectionBefore)) return;
        const nextRole = tx.draft.current;
        setRoleDirect(nextRole);
        if (tx.preview && tx.transformTargetsBefore) {
          collabBridge?.previewTransform?.(
            tx.transformTargetsBefore,
            captureDecorationTransforms(nextRole, tx.selectionBefore)
          );
        }
        return;
      }
      const current = roleRef.current;
      const nextRole = applyTransformUpdate(current, updater);
      if (nextRole === current) return;
      setRoleDirect(nextRole);
    },
    [activeRoleTxRef, collabBridge, roleRef, selectedIdsRef, setRoleDirect]
  );

  const updateBaseRoleAppearance = useCallback(
    (update: BaseRoleAppearanceUpdate) => {
      flushTransientRef.current(false);
      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      if (!draft.patchBaseAppearance(update)) return;
      const committed = draft.finalize();
      if (!committed) return;
      if (!commitDraftResult(committed, undefined, undefined)) return;
      setRoleDirect(committed.after);
    },
    [commitDraftResult, roleRef, setRoleDirect]
  );

  const updateGroupRole = useCallback(
    (update: GroupRoleUpdate): boolean => {
      flushTransientRef.current(false);
      if (update.type === 'rename') {
        const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
        if (!draft.patchGroupFields(update.groupId, { name: update.name })) return false;
        const committed = draft.finalize();
        if (!committed) return false;
        if (!commitDraftResult(committed, undefined, undefined)) return false;
        setRoleDirect(committed.after);
        return true;
      }
      const nextRole = applyBaseGroupVisibilityUpdate(roleRef.current, update.groupId, update.visible);
      if (nextRole === roleRef.current) return false;
      commitRolePreservingSelection(nextRole);
      return true;
    },
    [commitDraftResult, commitRolePreservingSelection, roleRef, setRoleDirect]
  );

  const applyUndoEntry = useCallback(
    (entry: RoleHistoryEntry): RoleHistoryEntry => {
      const result = resolveRoleHistoryUndo(roleRef.current, entry);
      setRoleDirect(result.nextRole);
      restoreHistorySelection(result.restoreSelectionIds);
      return result.inverseEntry;
    },
    [restoreHistorySelection, roleRef, setRoleDirect]
  );

  const applyRedoEntry = useCallback(
    (entry: RoleHistoryEntry): RoleHistoryEntry => {
      const result = resolveRoleHistoryRedo(roleRef.current, entry);
      setRoleDirect(result.nextRole);
      restoreHistorySelection(result.restoreSelectionIds);
      return result.inverseEntry;
    },
    [restoreHistorySelection, roleRef, setRoleDirect]
  );

  const flushActiveTransient = useCallback((shouldRestoreSelection = true) => {
    const tx = activeRoleTxRef.current;
    activeRoleTxRef.current = null;
    if (!tx) return;

    const collabActive = Boolean(collabBridge?.isActive());
    if (tx.startedInCollab !== undefined && tx.startedInCollab !== collabActive) {
      collabBridge?.finishTransformPreview?.(false);
      return;
    }

    if (tx.preview && collabBridge?.finishTransformPreview) {
      if (!collabActive) {
        if (collabBridge.finishTransformPreview(false) !== undefined) {
          return;
        }
      } else {
        const txId = nextHistoryTxId();
        const committedPreview = collabBridge.finishTransformPreview(true, txId);
        if (committedPreview !== undefined) {
          if (committedPreview) {
            globalHistory.push({
              domain: 'role-crdt',
              txId,
              selectionIds: tx.selectionBefore,
              inverseSelectionIds: tx.selectionBefore
            });
          }
          if (shouldRestoreSelection) restoreSelection(tx.selectionBefore);
          return;
        }
      }
    }

    const committed = tx.draft.finalize();
    if (committed) {
      const selectionAfter = tx.transformTargetsBefore
        ? tx.selectionBefore
        : selectionIdsForCommand(selectedIdsRef.current, tx.selectionBefore);
      commitDraftResult(committed, tx.selectionBefore, selectionAfter);
    }
    if (shouldRestoreSelection) {
      restoreSelection(selectionIdsForCommand(tx.selectionBefore, selectedIdsRef.current));
    }
  }, [activeRoleTxRef, collabBridge, commitDraftResult, globalHistory, restoreSelection, selectedIdsRef]);

  flushTransientRef.current = flushActiveTransient;

  const commitTransient = useCallback(() => {
    flushActiveTransient(true);
  }, [flushActiveTransient]);

  const undo = useCallback(() => {
    commitTransient();
    globalHistory.undo((entry) =>
      dispatchGlobalHistoryUndo(entry, {
        role: { applyUndo: applyUndoEntry, applyRedo: applyRedoEntry },
        roleCrdt: {
          bridge: collabBridge,
          getCurrentRole: () => roleRef.current,
          restoreSelection: restoreHistorySelection
        }
      })
    );
  }, [applyRedoEntry, applyUndoEntry, collabBridge, commitTransient, globalHistory, restoreHistorySelection, roleRef]);

  const redo = useCallback(() => {
    commitTransient();
    globalHistory.redo((entry) =>
      dispatchGlobalHistoryRedo(entry, {
        role: { applyUndo: applyUndoEntry, applyRedo: applyRedoEntry },
        roleCrdt: {
          bridge: collabBridge,
          getCurrentRole: () => roleRef.current,
          restoreSelection: restoreHistorySelection
        }
      })
    );
  }, [applyRedoEntry, applyUndoEntry, collabBridge, commitTransient, globalHistory, restoreHistorySelection, roleRef]);

  const clearRedo = useCallback(() => {
    globalHistory.clearRedo();
  }, [globalHistory]);

  const cancelTransient = useCallback(() => {
    const tx = activeRoleTxRef.current;
    activeRoleTxRef.current = null;
    const collabActive = Boolean(collabBridge?.isActive());
    if (tx && tx.startedInCollab !== undefined && tx.startedInCollab !== collabActive) {
      collabBridge?.finishTransformPreview?.(false);
      return;
    }
    if (collabBridge?.finishTransformPreview?.(false) === undefined && tx) {
      if (tx.transformTargetsBefore) {
        setRoleDirect(applyDecorationTransformTarget(roleRef.current, tx.transformTargetsBefore));
      } else {
        setRoleDirect(tx.draft.base);
      }
    }
  }, [activeRoleTxRef, collabBridge, roleRef, setRoleDirect]);

  const importRole = useCallback(
    (nextRole: RoleDocument, collapsedGroupIds?: readonly string[]) => {
      cancelPendingRestore?.();
      cancelTransient();
      selectedIdsRef.current = [];
      setSelectedLayerIds([]);
      replaceCollapsedGroupIds(collapsedGroupIds);
      if (collabBridge?.isActive()) {
        const txId = nextHistoryTxId();
        collabBridge.replaceDocument(nextRole, txId);
        globalHistory.push({ domain: 'role-crdt', txId });
        setRoleDirect(nextRole);
        return;
      }
      historyIdPoolRef.current = createHistoryIdPool();
      globalHistory.clear();
      setRoleDirect(nextRole);
    },
    [cancelPendingRestore, cancelTransient, collabBridge, globalHistory, replaceCollapsedGroupIds, selectedIdsRef, setRoleDirect, setSelectedLayerIds]
  );

  const beginTransient = useCallback(
    (preview = false) => {
      if (activeRoleTxRef.current) return;
      const session = beginTransientSession(roleRef.current, stableSelectedIds, selectedIdsRef.current);
      activeRoleTxRef.current = {
        draft: createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current),
        selectionBefore: session.selectionIds,
        preview,
        startedInCollab: Boolean(collabBridge?.isActive()),
        transformTargetsBefore: session.transformBefore
      };
    },
    [activeRoleTxRef, collabBridge, roleRef, selectedIdsRef, stableSelectedIds]
  );

  const withTransformHistory = useCallback(
    (action: () => void, restoreIds = selectedIdsRef.current) => {
      if (activeRoleTxRef.current) {
        action();
        return;
      }
      const selectionIds = commandSelectionIdsForRole(roleRef.current, restoreIds, selectedIdsRef.current);
      const beforeTarget = captureDecorationTransforms(roleRef.current, selectionIds);
      if (!beforeTarget.length) {
        action();
        return;
      }

      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      activeRoleTxRef.current = {
        draft,
        selectionBefore: selectionIds,
        preview: false,
        transformTargetsBefore: beforeTarget
      };
      try {
        action();
      } finally {
        activeRoleTxRef.current = null;
      }

      const committed = draft.finalize();
      if (!committed) return;
      commitDraftResult(committed, selectionIds, selectionIds);
      restoreSelection(selectionIds);
    },
    [activeRoleTxRef, commitDraftResult, restoreSelection, roleRef, selectedIdsRef]
  );

  return {
    canUndo: globalHistory.canUndo,
    canRedo: globalHistory.canRedo,
    setRoleDirect,
    commitRole,
    commitRolePreservingSelection,
    commitSelectedDeletion,
    commitDirectTranslate,
    commitDirectDecorationPatch,
    commitDirectVisibility,
    commitDirectToggleVisibility,
    applySilentTransformUpdate,
    updateBaseRoleAppearance,
    updateGroupRole,
    importRole,
    withTransformHistory,
    restoreHistorySelection,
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
