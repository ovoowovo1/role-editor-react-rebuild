import { useEffect, useRef } from 'react';
import { applyBaseGroupVisibilityUpdate, type GroupRoleUpdate } from '../lib/editor/editorGroupMutations';
import { resolveRoleHistoryRedo, resolveRoleHistoryUndo } from '../lib/editor/editorHistoryCommands';
import type { HistoryIdPool, RoleHistoryEntry, RoleHistoryPatch } from '../lib/editor/editorHistoryTypes';
import { type BaseRoleAppearanceUpdate, selectionIdsToRestoreForRole } from '../lib/editor/editorRoleCommands';
import { createHistoryIdPool, createRoleHistoryPatch, isDirectYjsPatch } from '../lib/editor/editorRoleHistoryPatch';
import { patchDecorationForSelectionDrag } from '../lib/editor/editorSelectionCommands';
import { removeSelectedDecos } from '../lib/editor/editorTransformUtils';
import { createRoleHistoryDispatchHandlers, dispatchGlobalHistoryRedo, dispatchGlobalHistoryUndo } from '../lib/editor/historyDispatcher';
import { createRoleTransactionDraft, type RoleDraftCommit } from '../lib/editor/roleTransactionDraft';
import type { DecorationLayer, RoleDocument } from '../types/role';
import type { UseRoleHistoryControllerOptions } from './roleHistoryControllerTypes';
import { useRoleTransientTransaction } from './useRoleTransientTransaction';
import { useStableController } from './useStableController';

export type { UseRoleHistoryControllerOptions };

export function useRoleHistoryController(options: UseRoleHistoryControllerOptions) {
  const historyIdPoolRef = useRef<HistoryIdPool>(createHistoryIdPool());
  const txCounterRef = useRef(0);
  const { activeRoleTxRef, globalHistory } = options;

  // Release interned layer/group IDs and discard stale transient transactions
  // whenever the history stack is cleared (e.g., new design, import, or room switch).
  useEffect(
    () =>
      globalHistory.subscribeSync(action => {
        if (action === 'clear') {
          activeRoleTxRef.current = null;
          historyIdPoolRef.current = createHistoryIdPool();
        }
      }),
    [activeRoleTxRef, globalHistory]
  );

  const core = useStableController(options, get => {
    const nextHistoryTxId = (): string => {
      txCounterRef.current += 1;
      return `role-tx-${txCounterRef.current}`;
    };

    const restoreHistorySelection = (ids: string[] | undefined) => {
      if (ids === undefined) return;
      const { selectedIdsRef, setSelectedLayerIds, restoreSelection } = get();
      selectedIdsRef.current = [];
      setSelectedLayerIds([]);
      restoreSelection(ids);
    };

    const commitCollabResult = (
      before: RoleDocument,
      after: RoleDocument,
      selectionBefore?: string[],
      selectionAfter?: string[],
      directPatch?: RoleHistoryPatch
    ): boolean => {
      const { collabBridge, globalHistory: gh } = get();
      if (!collabBridge) return false;
      const txId = nextHistoryTxId();
      const written =
        directPatch && collabBridge.commitPatch ? collabBridge.commitPatch(before, after, directPatch, txId) : collabBridge.commitDiff(before, after, txId);
      if (!written) return false;
      gh.push(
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
    };

    const commitDraftResult = (committed: RoleDraftCommit, selectionBefore?: string[], selectionAfter?: string[]): boolean => {
      const { collabBridge, globalHistory: gh } = get();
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
      gh.push({ domain: 'role', entry });
      return true;
    };

    return { nextHistoryTxId, restoreHistorySelection, commitCollabResult, commitDraftResult };
  });

  const transient = useRoleTransientTransaction({
    activeRoleTxRef: options.activeRoleTxRef,
    collabBridge: options.collabBridge,
    roleRef: options.roleRef,
    setRoleDirect: options.setRoleDirect,
    stableSelectedIds: options.stableSelectedIds,
    selectedIdsRef: options.selectedIdsRef,
    restoreSelection: options.restoreSelection,
    historyIdPoolRef,
    push: options.globalHistory.push,
    commitDraftResult: core.commitDraftResult,
    nextHistoryTxId: core.nextHistoryTxId
  });

  const actions = useStableController(options, get => {
    const publishRoleCommit = (nextRole: RoleDocument, selectionAfter?: string[]) => {
      const { cancelPendingRestore, setRoleDirect, selectedIdsRef, setSelectedLayerIds } = get();
      cancelPendingRestore?.();
      setRoleDirect(nextRole);
      if (selectionAfter !== undefined) {
        const nextIds = selectionIdsToRestoreForRole(nextRole, selectionAfter);
        selectedIdsRef.current = nextIds;
        setSelectedLayerIds(nextIds);
      }
    };

    const commitNextRole = (nextRole: RoleDocument, selectionAfter?: string[], skipFlush = false) => {
      if (!skipFlush) transient.flushActiveTransient(false);
      const { roleRef, selectedIdsRef } = get();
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
      if (!core.commitDraftResult(committed, selectionBefore, selectionAfter)) return false;
      publishRoleCommit(nextRole, selectionAfter);
      return true;
    };

    const runDraftTransaction = (
      mutate: (draft: ReturnType<typeof createRoleTransactionDraft>) => boolean,
      txOptions?: {
        selectionBefore?: string[];
        selectionAfter?: string[];
        publishSelection?: string[];
        restoreSelectionIds?: string[];
      }
    ): boolean => {
      transient.flushActiveTransient(false);
      const { roleRef, setRoleDirect, restoreSelection } = get();
      const draft = createRoleTransactionDraft(roleRef.current, historyIdPoolRef.current);
      if (!mutate(draft)) return false;
      const committed = draft.finalize();
      if (!committed) return false;
      if (!core.commitDraftResult(committed, txOptions?.selectionBefore, txOptions?.selectionAfter)) return false;
      if (txOptions?.publishSelection !== undefined) {
        publishRoleCommit(committed.after, txOptions.publishSelection);
      } else {
        setRoleDirect(committed.after);
        if (txOptions?.restoreSelectionIds !== undefined) {
          restoreSelection(txOptions.restoreSelectionIds);
        }
      }
      return true;
    };

    const applyHistoryEntry = (entry: RoleHistoryEntry, direction: 'undo' | 'redo'): RoleHistoryEntry => {
      const { roleRef, setRoleDirect } = get();
      const result = direction === 'undo' ? resolveRoleHistoryUndo(roleRef.current, entry) : resolveRoleHistoryRedo(roleRef.current, entry);
      setRoleDirect(result.nextRole);
      core.restoreHistorySelection(result.restoreSelectionIds);
      return result.inverseEntry;
    };

    const applyUndoEntry = (entry: RoleHistoryEntry): RoleHistoryEntry => applyHistoryEntry(entry, 'undo');
    const applyRedoEntry = (entry: RoleHistoryEntry): RoleHistoryEntry => applyHistoryEntry(entry, 'redo');

    const commitTransient = () => {
      transient.flushActiveTransient(true);
    };

    const navigateHistory = (direction: 'undo' | 'redo') => {
      commitTransient();
      const { collabBridge, roleRef, globalHistory: gh } = get();
      const handlers = createRoleHistoryDispatchHandlers({
        applyUndo: applyUndoEntry,
        applyRedo: applyRedoEntry,
        bridge: collabBridge,
        getCurrentRole: () => roleRef.current,
        restoreSelection: core.restoreHistorySelection
      });
      if (direction === 'undo') gh.undo(entry => dispatchGlobalHistoryUndo(entry, handlers));
      else gh.redo(entry => dispatchGlobalHistoryRedo(entry, handlers));
    };

    return {
      commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]) {
        commitNextRole(nextRole, afterSelectionIds ?? get().selectedIdsRef.current);
      },
      commitRolePreservingSelection(nextRole: RoleDocument) {
        return commitNextRole(nextRole);
      },
      commitSelectedDeletion(ids: string[]) {
        transient.flushActiveTransient(false);
        const { roleRef, collabBridge, selectedIdsRef } = get();
        const before = roleRef.current;
        const after = removeSelectedDecos(before, ids);
        if (!after) return;
        if (!collabBridge?.isActive()) {
          commitNextRole(after, [], true);
          return;
        }
        if (core.commitCollabResult(before, after, selectedIdsRef.current, [])) publishRoleCommit(after, []);
      },
      commitDirectTranslate(ids: readonly string[], dx: number, dy: number, selectionIds: string[]) {
        runDraftTransaction(draft => draft.translateDecorations(ids, dx, dy), {
          selectionBefore: selectionIds,
          selectionAfter: selectionIds,
          restoreSelectionIds: selectionIds
        });
      },
      commitDirectDecorationPatch(id: string, patch: Partial<DecorationLayer>, selectedIds: string[], commit: boolean) {
        const { activeRoleTxRef: txRef, roleRef, setRoleDirect } = get();
        if (!commit) {
          const tx = txRef.current;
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
      commitDirectVisibility(ids: readonly string[], visible: boolean) {
        const sel = get().selectedIdsRef.current;
        runDraftTransaction(draft => draft.setDecorationsVisibility(ids, visible), {
          selectionBefore: sel,
          selectionAfter: sel
        });
      },
      commitDirectToggleVisibility(id: string) {
        const sel = get().selectedIdsRef.current;
        runDraftTransaction(draft => draft.toggleDecorationVisibility(id), {
          selectionBefore: sel,
          selectionAfter: sel
        });
      },
      updateBaseRoleAppearance(update: BaseRoleAppearanceUpdate) {
        runDraftTransaction(draft => draft.patchBaseAppearance(update));
      },
      updateGroupRole(update: GroupRoleUpdate): boolean {
        if (update.type === 'rename') {
          return runDraftTransaction(draft => draft.patchGroupFields(update.groupId, { name: update.name }));
        }
        transient.flushActiveTransient(false);
        const { roleRef } = get();
        const nextRole = applyBaseGroupVisibilityUpdate(roleRef.current, update.groupId, update.visible);
        if (nextRole === roleRef.current) return false;
        return commitNextRole(nextRole);
      },
      applyUndoEntry,
      applyRedoEntry,
      commitTransient,
      undo: () => navigateHistory('undo'),
      redo: () => navigateHistory('redo'),
      importRole(nextRole: RoleDocument, collapsedGroupIds?: readonly string[]) {
        const { cancelPendingRestore, selectedIdsRef, setSelectedLayerIds, replaceCollapsedGroupIds, collabBridge, globalHistory: gh, setRoleDirect } = get();
        cancelPendingRestore?.();
        transient.cancelTransient();
        selectedIdsRef.current = [];
        setSelectedLayerIds([]);
        replaceCollapsedGroupIds(collapsedGroupIds);
        if (collabBridge?.isActive()) {
          const txId = core.nextHistoryTxId();
          collabBridge.replaceDocument(nextRole, txId);
          gh.push({ domain: 'role-crdt', txId });
          setRoleDirect(nextRole);
          return;
        }
        historyIdPoolRef.current = createHistoryIdPool();
        gh.clear();
        setRoleDirect(nextRole);
      }
    };
  });

  return {
    canUndo: globalHistory.canUndo,
    canRedo: globalHistory.canRedo,
    setRoleDirect: options.setRoleDirect,
    ...actions,
    applySilentTransformUpdate: transient.applySilentTransformUpdate,
    withTransformHistory: transient.withTransformHistory,
    restoreHistorySelection: core.restoreHistorySelection,
    clearRedo: globalHistory.clearRedo,
    beginTransient: transient.beginTransient,
    cancelTransient: transient.cancelTransient
  };
}
