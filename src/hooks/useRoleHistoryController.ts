import { useCallback, useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { selectionIdsToRestoreForRole, type BaseRoleAppearanceUpdate } from '../lib/editor/editorRoleCommands';
import { applyBaseGroupVisibilityUpdate, type GroupRoleUpdate } from '../lib/editor/editorGroupMutations';
import { useRoleTransientTransaction } from './useRoleTransientTransaction';
import { resolveRoleHistoryRedo, resolveRoleHistoryUndo } from '../lib/editor/editorHistoryCommands';
import { createHistoryIdPool, createRoleHistoryPatch, isDirectYjsPatch } from '../lib/editor/editorRoleHistoryPatch';
import { dispatchGlobalHistoryRedo, dispatchGlobalHistoryUndo } from '../lib/editor/historyDispatcher';
import { createRoleTransactionDraft, type ActiveRoleTransaction, type RoleDraftCommit } from '../lib/editor/roleTransactionDraft';
import { patchDecorationForSelectionDrag } from '../lib/editor/editorSelectionCommands';
import { removeSelectedDecos } from '../lib/editor/editorTransformUtils';
import type { HistoryIdPool, RoleHistoryEntry, RoleHistoryPatch } from '../lib/editor/editorHistoryTypes';
import type { RoleCollabBridge } from '../types/collab';
import type { DecorationLayer, RoleDocument } from '../types/role';
import type { GlobalHistoryController } from './useGlobalHistory';

export interface UseRoleHistoryControllerOptions {
  globalHistory: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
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

let globalTxCounter = 0;
function nextHistoryTxId(): string {
  globalTxCounter += 1;
  return `role-tx-${globalTxCounter}`;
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
  const { push, subscribeSync, clear, clearRedo, undo: undoHistory, redo: redoHistory } = globalHistory;

  // Release interned layer/group IDs and discard stale transient transactions
  // whenever the history stack is cleared (e.g., new design, import, or room switch).
  useEffect(
    () =>
      subscribeSync(action => {
        if (action === 'clear') {
          activeRoleTxRef.current = null;
          historyIdPoolRef.current = createHistoryIdPool();
        }
      }),
    [activeRoleTxRef, subscribeSync]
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
    (before: RoleDocument, after: RoleDocument, selectionBefore?: string[], selectionAfter?: string[], directPatch?: RoleHistoryPatch): boolean => {
      if (!collabBridge) return false;
      const txId = nextHistoryTxId();
      const written =
        directPatch && collabBridge.commitPatch ? collabBridge.commitPatch(before, after, directPatch, txId) : collabBridge.commitDiff(before, after, txId);
      if (!written) return false;
      push(
        selectionBefore === undefined && selectionAfter === undefined
          ? { domain: 'role-crdt', txId }
          : {
              domain: 'role-crdt',
              txId,
              selectionIds: selectionBefore,
              inverseSelectionIds: selectionAfter ?? selectionBefore
            }
      );
      return true;
    },
    [collabBridge, push]
  );

  const commitDraftResult = useCallback(
    (committed: RoleDraftCommit, selectionBefore?: string[], selectionAfter?: string[]): boolean => {
      if (collabBridge?.isActive()) {
        return commitCollabResult(
          committed.before,
          committed.after,
          selectionBefore,
          selectionAfter,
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
      push({ domain: 'role', entry });
      return true;
    },
    [collabBridge, commitCollabResult, push]
  );

  const { beginTransient, applySilentTransformUpdate, flushActiveTransient, cancelTransient, withTransformHistory } = useRoleTransientTransaction({
    activeRoleTxRef,
    collabBridge,
    roleRef,
    setRoleDirect,
    stableSelectedIds,
    selectedIdsRef,
    restoreSelection,
    historyIdPoolRef,
    push,
    commitDraftResult,
    nextHistoryTxId
  });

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
      flushActiveTransient(false);
      const before = roleRef.current;
      const patch = createRoleHistoryPatch(before, nextRole, historyIdPoolRef.current);
      if (!patch) return false;
      const committed: RoleDraftCommit = {
        before,
        after: nextRole,
        patch,
        directYjsEligible: isDirectYjsPatch(patch)
      };
      const selectionBefore = selectionAfter === undefined ? undefined : selectedIdsRef.current;
      if (!commitDraftResult(committed, selectionBefore, selectionAfter)) return false;
      publishRoleCommit(nextRole, selectionAfter);
      return true;
    },
    [flushActiveTransient, commitDraftResult, publishRoleCommit, roleRef, selectedIdsRef]
  );

  const commitSelectedDeletion = useCallback(
    (ids: string[]) => {
      flushActiveTransient(false);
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
    [flushActiveTransient, collabBridge, commitCollabResult, commitNextRole, publishRoleCommit, roleRef, selectedIdsRef]
  );

  const commitRole = useCallback(
    (nextRole: RoleDocument, afterSelectionIds = selectedIdsRef.current) => {
      commitNextRole(nextRole, afterSelectionIds);
    },
    [commitNextRole, selectedIdsRef]
  );

  const commitRolePreservingSelection = useCallback(
    (nextRole: RoleDocument) => {
      return commitNextRole(nextRole);
    },
    [commitNextRole]
  );

  const runDraftTransaction = useCallback(
    (
      mutate: (draft: ReturnType<typeof createRoleTransactionDraft>) => boolean,
      options?: {
        selectionBefore?: string[];
        selectionAfter?: string[];
        publishSelection?: string[];
        restoreSelectionIds?: string[];
      }
    ): boolean => {
      flushActiveTransient(false);
      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      if (!mutate(draft)) return false;
      const committed = draft.finalize();
      if (!committed) return false;
      if (!commitDraftResult(committed, options?.selectionBefore, options?.selectionAfter)) return false;
      if (options?.publishSelection !== undefined) {
        publishRoleCommit(committed.after, options.publishSelection);
      } else {
        setRoleDirect(committed.after);
        if (options?.restoreSelectionIds !== undefined) {
          restoreSelection(options.restoreSelectionIds);
        }
      }
      return true;
    },
    [commitDraftResult, flushActiveTransient, publishRoleCommit, restoreSelection, roleRef, setRoleDirect]
  );

  const commitDirectTranslate = useCallback(
    (ids: readonly string[], dx: number, dy: number, selectionIds: string[]) => {
      runDraftTransaction(draft => draft.translateDecorations(ids, dx, dy), {
        selectionBefore: selectionIds,
        selectionAfter: selectionIds,
        restoreSelectionIds: selectionIds
      });
    },
    [runDraftTransaction]
  );

  const commitDirectDecorationPatch = useCallback(
    (id: string, patch: Partial<DecorationLayer>, selectedIds: string[], commit: boolean) => {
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

      runDraftTransaction(draft => draft.patchDecorationForSelectionDrag(id, patch, selectedIds), {
        selectionBefore: selectedIds,
        selectionAfter: selectedIds,
        publishSelection: selectedIds
      });
    },
    [activeRoleTxRef, roleRef, runDraftTransaction, setRoleDirect]
  );

  const commitDirectVisibility = useCallback(
    (ids: readonly string[], visible: boolean) => {
      const sel = selectedIdsRef.current;
      runDraftTransaction(draft => draft.setDecorationsVisibility(ids, visible), {
        selectionBefore: sel,
        selectionAfter: sel
      });
    },
    [runDraftTransaction, selectedIdsRef]
  );

  const commitDirectToggleVisibility = useCallback(
    (id: string) => {
      const sel = selectedIdsRef.current;
      runDraftTransaction(draft => draft.toggleDecorationVisibility(id), {
        selectionBefore: sel,
        selectionAfter: sel
      });
    },
    [runDraftTransaction, selectedIdsRef]
  );

  const updateBaseRoleAppearance = useCallback(
    (update: BaseRoleAppearanceUpdate) => {
      runDraftTransaction(draft => draft.patchBaseAppearance(update));
    },
    [runDraftTransaction]
  );

  const updateGroupRole = useCallback(
    (update: GroupRoleUpdate): boolean => {
      if (update.type === 'rename') {
        return runDraftTransaction(draft => draft.patchGroupFields(update.groupId, { name: update.name }));
      }
      flushActiveTransient(false);
      const nextRole = applyBaseGroupVisibilityUpdate(roleRef.current, update.groupId, update.visible);
      if (nextRole === roleRef.current) return false;
      return commitRolePreservingSelection(nextRole);
    },
    [commitRolePreservingSelection, flushActiveTransient, roleRef, runDraftTransaction]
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

  const commitTransient = useCallback(() => {
    flushActiveTransient(true);
  }, [flushActiveTransient]);

  const navigateHistory = useCallback(
    (direction: 'undo' | 'redo') => {
      commitTransient();
      const handlers = {
        role: { applyUndo: applyUndoEntry, applyRedo: applyRedoEntry },
        roleCrdt: {
          bridge: collabBridge,
          getCurrentRole: () => roleRef.current,
          restoreSelection: restoreHistorySelection
        }
      };
      if (direction === 'undo') undoHistory(entry => dispatchGlobalHistoryUndo(entry, handlers));
      else redoHistory(entry => dispatchGlobalHistoryRedo(entry, handlers));
    },
    [applyRedoEntry, applyUndoEntry, collabBridge, commitTransient, undoHistory, redoHistory, restoreHistorySelection, roleRef]
  );

  const undo = useCallback(() => navigateHistory('undo'), [navigateHistory]);
  const redo = useCallback(() => navigateHistory('redo'), [navigateHistory]);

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
        push({ domain: 'role-crdt', txId });
        setRoleDirect(nextRole);
        return;
      }
      historyIdPoolRef.current = createHistoryIdPool();
      clear();
      setRoleDirect(nextRole);
    },
    [cancelPendingRestore, cancelTransient, collabBridge, clear, push, replaceCollapsedGroupIds, selectedIdsRef, setRoleDirect, setSelectedLayerIds]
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
