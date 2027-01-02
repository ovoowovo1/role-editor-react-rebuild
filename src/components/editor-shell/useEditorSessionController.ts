import { useEffect } from 'react';
import type { GlobalHistoryController } from '../../hooks/useGlobalHistory';
import { useReferenceImageLayers } from '../../hooks/useReferenceImageLayers';
import { useStableController } from '../../hooks/useStableController';
import { t } from '../../i18n';
import { layerIndex } from '../../lib/editor/decorationEdits';
import type { GlobalHistoryEntry } from '../../lib/editor/editorHistoryTypes';
import {
  createRoleHistoryDispatchHandlers,
  dispatchGlobalHistoryRedo,
  dispatchGlobalHistoryUndo,
  type HistoryDispatchHandlers
} from '../../lib/editor/historyDispatcher';
import type { LayerViewState } from '../../lib/editor/layerViewState';
import type { BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { RoleCollabBridge } from '../../types/collab';
import type { PinOutlineDraft } from '../../types/pinOutline';
import type { SerializedLayerViewState } from '../../types/role';
import type { EditorApi } from './types';

export interface ShellDraftHistoryTarget {
  applyPinOutlineDraft(draft: PinOutlineDraft): void;
  applyBlackAreaFillDraft(draft: BlackAreaFillDraft): void;
}

interface UseEditorSessionControllerOptions {
  editor: EditorApi;
  shell: ShellDraftHistoryTarget;
  history: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
  lockedReferenceImageIds?: ReadonlySet<string>;
  onRestoreLayerView?(state?: SerializedLayerViewState): void;
  onApplyLayerViewState?(state: LayerViewState): void;
  onSuppressNextAutoSolo?(): void;
  setStatus(message: string): void;
}

function hasRoleHistoryDomain(entry: GlobalHistoryEntry): boolean {
  if (entry.domain === 'role' || entry.domain === 'role-crdt') return true;
  if (entry.domain === 'composite') return entry.entries.some(hasRoleHistoryDomain);
  return false;
}

export function useEditorSessionController(options: UseEditorSessionControllerOptions) {
  const { editor, history, collabBridge } = options;
  const reference = useReferenceImageLayers({
    positionRange: editor.role.positionRange,
    history
  });

  const { subscribeSync } = history;
  useEffect(
    () =>
      subscribeSync((action, liveRoleCrdtTxIds) => {
        collabBridge?.syncHistoryState?.(action, liveRoleCrdtTxIds);
      }),
    [collabBridge, subscribeSync]
  );

  const actions = useStableController({ ...options, reference }, get => {
    const clearSelection = () => {
      const { editor: ed, reference: ref } = get();
      ed.clearSelection();
      ref.selectImage(null);
    };

    const buildHandlers = (): HistoryDispatchHandlers => {
      const { editor: ed, shell: sh, collabBridge: bridge, reference: ref, onApplyLayerViewState } = get();
      return {
        ...createRoleHistoryDispatchHandlers({
          applyUndo: ed.applyUndoEntry,
          applyRedo: ed.applyRedoEntry,
          bridge,
          getCurrentRole: () => ed.roleRef?.current ?? ed.role,
          restoreSelection: ids => ed.restoreHistorySelection?.(ids)
        }),
        referenceImage: { applySnapshot: ref.applySnapshot },
        pinOutline: { applyDraft: sh.applyPinOutlineDraft },
        blackAreaFill: { applyDraft: sh.applyBlackAreaFillDraft },
        layerView: onApplyLayerViewState ? { applyState: onApplyLayerViewState } : undefined
      };
    };

    const runHistoryStep = (direction: 'undo' | 'redo') => {
      const { editor: ed, reference: ref, history: hist, onSuppressNextAutoSolo } = get();
      ed.commitTransient?.();
      ref.commitTransform();
      const handlers = buildHandlers();
      const execute = direction === 'undo' ? hist.undo : hist.redo;
      const dispatch = direction === 'undo' ? dispatchGlobalHistoryUndo : dispatchGlobalHistoryRedo;
      execute(entry => {
        const roleEntry = hasRoleHistoryDomain(entry);
        const beforeDecoIndex = roleEntry && ed.roleRef ? layerIndex(ed.roleRef.current.decorations) : null;
        const inverse = dispatch(entry, handlers);
        if (roleEntry) {
          const afterDecoIndex = ed.roleRef ? layerIndex(ed.roleRef.current.decorations) : null;
          if (!ed.roleRef || beforeDecoIndex !== afterDecoIndex) {
            onSuppressNextAutoSolo?.();
          }
        }
        return inverse;
      });
    };

    return {
      clearSelection,
      selectRole(id: string, additive: boolean) {
        const { editor: ed, reference: ref } = get();
        ref.selectImage(null);
        ed.selectDecoration(id, additive);
      },
      selectManyRole(ids: string[]) {
        const { editor: ed, reference: ref } = get();
        ref.selectImage(null);
        ed.selectMultipleDecorations(ids);
      },
      selectGroup(id: string, additive: boolean) {
        const { editor: ed, reference: ref } = get();
        ref.selectImage(null);
        ed.selectGroup(id, additive);
      },
      selectReferenceImage(id: string) {
        const { editor: ed, reference: ref } = get();
        ed.clearSelection();
        ref.selectImage(id);
      },
      commitReferenceImageDrag(id: string, dx: number, dy: number) {
        const { lockedReferenceImageIds, reference: ref } = get();
        if (lockedReferenceImageIds?.has(id)) return;
        const image = ref.images.find(entry => entry.id === id);
        if (!image) return;
        ref.updateImage(id, { x: image.x + dx, y: image.y + dy });
      },
      undo: () => runHistoryStep('undo'),
      redo: () => runHistoryStep('redo'),
      importRole(
        nextRole: Parameters<EditorApi['importRole']>[0],
        collapsedGroupIds?: Parameters<EditorApi['importRole']>[1],
        layerViewState?: SerializedLayerViewState
      ) {
        const { editor: ed, reference: ref, onRestoreLayerView } = get();
        ref.clear();
        onRestoreLayerView?.(layerViewState);
        ed.importRole(nextRole, collapsedGroupIds);
      },
      async addReferenceImage(file: File) {
        const { reference: ref, setStatus } = get();
        try {
          clearSelection();
          const imageId = await ref.addImageFile(file);
          if (imageId) setStatus(t('status.referenceImageAdded', { name: file.name }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setStatus(message);
          throw error instanceof Error ? error : new Error(message);
        }
      }
    };
  });

  return {
    reference,
    ...actions,
    canUndo: history.canUndo,
    canRedo: history.canRedo
  };
}
