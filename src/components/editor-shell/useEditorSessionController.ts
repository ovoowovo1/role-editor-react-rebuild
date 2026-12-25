import { useCallback, useEffect } from 'react';
import { t } from '../../i18n';
import type { GlobalHistoryController } from '../../hooks/useGlobalHistory';
import type { useRoleEditor } from '../../hooks/useRoleEditor';
import { useReferenceImageLayers } from '../../hooks/useReferenceImageLayers';
import {
  dispatchGlobalHistoryRedo,
  dispatchGlobalHistoryUndo,
  type HistoryDispatchHandlers
} from '../../lib/editor/historyDispatcher';
import type { RoleCollabBridge } from '../../types/collab';
import type { BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { PinOutlineDraft } from '../../types/pinOutline';
import type { LayerViewState } from '../../lib/editor/layerViewState';
import type { SerializedLayerViewState } from '../../types/role';

type EditorApi = ReturnType<typeof useRoleEditor>;

export interface ShellDraftHistoryTarget {
  applyPinOutlineDraft(draft: PinOutlineDraft): void;
  applyBlackAreaFillDraft(draft: BlackAreaFillDraft): void;
}

interface UseEditorSessionControllerOptions {
  editor: EditorApi;
  shell: ShellDraftHistoryTarget;
  history: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
  onRestoreLayerView?(state?: SerializedLayerViewState): void;
  onApplyLayerViewState?(state: LayerViewState): void;
  setStatus(message: string): void;
}

export function useEditorSessionController({
  editor,
  shell,
  history,
  collabBridge,
  onRestoreLayerView,
  onApplyLayerViewState,
  setStatus
}: UseEditorSessionControllerOptions) {
  const reference = useReferenceImageLayers({
    positionRange: editor.role.positionRange,
    history
  });

  useEffect(
    () =>
      history.subscribeSync((action, liveRoleCrdtTxIds) => {
        collabBridge?.syncHistoryState?.(action, liveRoleCrdtTxIds);
      }),
    [collabBridge, history]
  );

  const clearSelection = useCallback(() => {
    editor.clearSelection();
    reference.selectImage(null);
  }, [editor.clearSelection, reference.selectImage]);

  const selectRole = useCallback((id: string, additive: boolean) => {
    reference.selectImage(null);
    editor.selectDecoration(id, additive);
  }, [editor.selectDecoration, reference.selectImage]);

  const selectManyRole = useCallback((ids: string[]) => {
    reference.selectImage(null);
    editor.selectMultipleDecorations(ids);
  }, [editor.selectMultipleDecorations, reference.selectImage]);

  const selectGroup = useCallback((id: string, additive: boolean) => {
    reference.selectImage(null);
    editor.selectGroup(id, additive);
  }, [editor.selectGroup, reference.selectImage]);

  const selectReferenceImage = useCallback((id: string) => {
    editor.clearSelection();
    reference.selectImage(id);
  }, [editor.clearSelection, reference.selectImage]);

  const commitReferenceImageDrag = useCallback((id: string, dx: number, dy: number) => {
    const image = reference.images.find((entry) => entry.id === id);
    if (!image) return;
    reference.updateImage(id, { x: image.x + dx, y: image.y + dy });
  }, [reference.images, reference.updateImage]);

  const buildHandlers = useCallback((): HistoryDispatchHandlers => ({
    role: {
      applyUndo: editor.applyUndoEntry,
      applyRedo: editor.applyRedoEntry
    },
    roleCrdt: {
      bridge: collabBridge,
      getCurrentRole: () => editor.roleRef?.current ?? editor.role,
      restoreSelection: (ids) => editor.restoreHistorySelection?.(ids)
    },
    referenceImage: {
      applySnapshot: reference.applySnapshot
    },
    pinOutline: {
      applyDraft: shell.applyPinOutlineDraft
    },
    blackAreaFill: {
      applyDraft: shell.applyBlackAreaFillDraft
    },
    layerView: onApplyLayerViewState ? { applyState: onApplyLayerViewState } : undefined
  }), [
    collabBridge,
    editor.applyRedoEntry,
    editor.applyUndoEntry,
    editor.restoreHistorySelection,
    editor.role,
    editor.roleRef,
    onApplyLayerViewState,
    reference.applySnapshot,
    shell.applyBlackAreaFillDraft,
    shell.applyPinOutlineDraft
  ]);

  const undo = useCallback(() => {
    const handlers = buildHandlers();
    history.undo((entry) => dispatchGlobalHistoryUndo(entry, handlers));
  }, [buildHandlers, history]);

  const redo = useCallback(() => {
    const handlers = buildHandlers();
    history.redo((entry) => dispatchGlobalHistoryRedo(entry, handlers));
  }, [buildHandlers, history]);

  const importRole = useCallback(
    (
      nextRole: Parameters<EditorApi['importRole']>[0],
      collapsedGroupIds?: Parameters<EditorApi['importRole']>[1],
      layerViewState?: SerializedLayerViewState
    ) => {
      reference.clear();
      onRestoreLayerView?.(layerViewState);
      editor.importRole(nextRole, collapsedGroupIds);
    },
    [editor.importRole, onRestoreLayerView, reference.clear]
  );

  const addReferenceImage = useCallback(async (file: File) => {
    try {
      clearSelection();
      const imageId = await reference.addImageFile(file);
      if (imageId) setStatus(t('status.referenceImageAdded', { name: file.name }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(message);
      throw error instanceof Error ? error : new Error(message);
    }
  }, [clearSelection, reference.addImageFile, setStatus]);

  return {
    reference,
    clearSelection,
    selectRole,
    selectManyRole,
    selectGroup,
    selectReferenceImage,
    commitReferenceImageDrag,
    importRole,
    addReferenceImage,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    undo,
    redo
  };
}
