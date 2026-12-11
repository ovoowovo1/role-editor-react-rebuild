import { useCallback } from 'react';
import { t } from '../../i18n';
import type { GlobalHistoryController } from '../../hooks/useGlobalHistory';
import type { useRoleEditor } from '../../hooks/useRoleEditor';
import { useReferenceImageLayers } from '../../hooks/useReferenceImageLayers';
import type { RoleCollabBridge } from '../../types/collab';
import type { BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { PinOutlineDraft } from '../../types/pinOutline';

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
  setStatus(message: string): void;
}

export function useEditorSessionController({
  editor,
  shell,
  history,
  collabBridge,
  setStatus
}: UseEditorSessionControllerOptions) {
  const reference = useReferenceImageLayers({
    positionRange: editor.role.positionRange,
    history
  });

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

  const undo = useCallback(() => {
    history.undo((entry) => {
      if (entry.domain === 'role-crdt') {
        return collabBridge?.undo() ? entry : null;
      }
      if (entry.domain === 'role') {
        return { domain: 'role', entry: editor.applyUndoEntry(entry.entry) };
      }
      if (entry.domain === 'reference-image') {
        reference.applySnapshot(entry.before);
        return entry;
      }
      if (entry.domain === 'pin-outline') {
        shell.applyPinOutlineDraft(entry.before);
        return entry;
      }
      shell.applyBlackAreaFillDraft(entry.before);
      return entry;
    });
  }, [
    collabBridge,
    editor.applyUndoEntry,
    history,
    reference.applySnapshot,
    shell.applyBlackAreaFillDraft,
    shell.applyPinOutlineDraft
  ]);

  const redo = useCallback(() => {
    history.redo((entry) => {
      if (entry.domain === 'role-crdt') {
        return collabBridge?.redo() ? entry : null;
      }
      if (entry.domain === 'role') {
        return { domain: 'role', entry: editor.applyRedoEntry(entry.entry) };
      }
      if (entry.domain === 'reference-image') {
        reference.applySnapshot(entry.after);
        return entry;
      }
      if (entry.domain === 'pin-outline') {
        shell.applyPinOutlineDraft(entry.after);
        return entry;
      }
      shell.applyBlackAreaFillDraft(entry.after);
      return entry;
    });
  }, [
    collabBridge,
    editor.applyRedoEntry,
    history,
    reference.applySnapshot,
    shell.applyBlackAreaFillDraft,
    shell.applyPinOutlineDraft
  ]);

  const importRole = useCallback(
    (
      nextRole: Parameters<EditorApi['importRole']>[0],
      collapsedGroupIds?: Parameters<EditorApi['importRole']>[1]
    ) => {
      reference.clear();
      editor.importRole(nextRole, collapsedGroupIds);
    },
    [editor.importRole, reference.clear]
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
