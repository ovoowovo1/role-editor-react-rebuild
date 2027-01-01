import type { MutableRefObject } from 'react';
import { beginTransientSession, commandSelectionIdsForRole, selectionIdsForCommand } from '../lib/editor/editorRoleCommands';
import { applyTransformUpdate } from '../lib/editor/editorTransformUpdates';
import { applyDecorationTransformTarget, captureDecorationTransforms } from '../lib/editor/editorTransformUtils';
import type { HistoryIdPool } from '../lib/editor/editorHistoryTypes';
import { createRoleTransactionDraft, type RoleDraftCommit } from '../lib/editor/roleTransactionDraft';
import type { RoleDocument } from '../types/role';
import type { UseRoleHistoryControllerOptions } from './roleHistoryControllerTypes';
import { useStableController } from './useStableController';

type TransientOptions = Pick<
  UseRoleHistoryControllerOptions,
  'activeRoleTxRef' | 'collabBridge' | 'roleRef' | 'setRoleDirect' | 'stableSelectedIds' | 'selectedIdsRef' | 'restoreSelection'
> & {
  historyIdPoolRef: MutableRefObject<HistoryIdPool>;
  push: UseRoleHistoryControllerOptions['globalHistory']['push'];
  commitDraftResult(commit: RoleDraftCommit, before?: string[], after?: string[]): boolean;
  nextHistoryTxId(): string;
};

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function useRoleTransientTransaction(options: TransientOptions) {
  return useStableController(options, get => {
    const flushActiveTransient = (shouldRestoreSelection = true) => {
      const { activeRoleTxRef, collabBridge, nextHistoryTxId, push, restoreSelection, selectedIdsRef, commitDraftResult } = get();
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
          if (collabBridge.finishTransformPreview(false) !== undefined) return;
        } else {
          const txId = nextHistoryTxId();
          const committedPreview = collabBridge.finishTransformPreview(true, txId);
          if (committedPreview !== undefined) {
            if (committedPreview) {
              push({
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
        const selectionAfter = tx.transformTargetsBefore ? tx.selectionBefore : selectionIdsForCommand(selectedIdsRef.current, tx.selectionBefore);
        commitDraftResult(committed, tx.selectionBefore, selectionAfter);
      }
      if (shouldRestoreSelection) {
        restoreSelection(selectionIdsForCommand(tx.selectionBefore, selectedIdsRef.current));
      }
    };

    return {
      flushActiveTransient,
      applySilentTransformUpdate(updater: (current: RoleDocument) => RoleDocument) {
        const { activeRoleTxRef, roleRef, selectedIdsRef, historyIdPoolRef, collabBridge, setRoleDirect } = get();
        let tx = activeRoleTxRef.current;
        if (tx) {
          if (!tx.synchronous) {
            const liveSelection = commandSelectionIdsForRole(roleRef.current, selectedIdsRef.current);
            if (liveSelection.length > 0 && !sameStringArray(liveSelection, tx.selectionBefore)) {
              const preview = tx.preview;
              flushActiveTransient(false);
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
          }
          if (!tx.draft.applyTransformUpdater(updater, tx.selectionBefore)) return;
          const nextRole = tx.draft.current;
          setRoleDirect(nextRole);
          if (tx.preview && tx.transformTargetsBefore) {
            collabBridge?.previewTransform?.(tx.transformTargetsBefore, captureDecorationTransforms(nextRole, tx.selectionBefore));
          }
          return;
        }
        const current = roleRef.current;
        const nextRole = applyTransformUpdate(current, updater);
        if (nextRole === current) return;
        setRoleDirect(nextRole);
      },
      cancelTransient() {
        const { activeRoleTxRef, collabBridge, roleRef, setRoleDirect } = get();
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
      },
      beginTransient(preview = false) {
        const { activeRoleTxRef, roleRef, stableSelectedIds, selectedIdsRef, historyIdPoolRef, collabBridge } = get();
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
      withTransformHistory(action: () => void, restoreIds?: string[]) {
        const { activeRoleTxRef, roleRef, selectedIdsRef, historyIdPoolRef, commitDraftResult, restoreSelection } = get();
        const targetRestoreIds = restoreIds ?? selectedIdsRef.current;
        if (activeRoleTxRef.current) {
          action();
          return;
        }
        const selectionIds = commandSelectionIdsForRole(roleRef.current, targetRestoreIds, selectedIdsRef.current);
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
          synchronous: true,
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
      }
    };
  });
}
