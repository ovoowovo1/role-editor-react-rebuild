import { useMemo } from 'react';
import { t } from '../../i18n';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import type { useRoleEditor } from '../../hooks/useRoleEditor';
import type { ReferenceImageLayer } from '../../types/referenceImage';

type EditorApi = ReturnType<typeof useRoleEditor>;
type ReferenceApi = {
  selectedImage: ReferenceImageLayer | null;
  removeImage(id: string): void;
  selectImage(id: string | null): void;
  updateImage(id: string, patch: { x?: number; y?: number; scale?: number; opacity?: number }, commit?: boolean): void;
};

export function useEditorShellShortcuts(
  editor: EditorApi,
  setStatus: (message: string) => void,
  reference?: ReferenceApi,
  undoOverride?: () => void,
  redoOverride?: () => void,
  onScrollToSelected?: () => void,
  onDeletePinOverride?: (() => boolean) | undefined,
  lockedReferenceImageIds?: ReadonlySet<string>,
  canDeletePin = false
) {
  const shortcutActions = useMemo(
    () => ({
      hasSelection: editor.selectedDecorationIds.length > 0 || Boolean(reference?.selectedImage),
      canGroupSelected: editor.canGroupSelected,
      canDeletePin,
      undo: undoOverride ?? editor.undo,
      redo: redoOverride ?? editor.redo,
      copy: editor.copySelected,
      paste: editor.pasteClipboard,
      selectAll: () => {
        reference?.selectImage(null);
        editor.selectAllDecorations();
      },
      groupSelected: () => {
        if (!editor.canGroupSelected) return;
        if (editor.groupSelected()) {
          setStatus(t('status.createdGroup'));
        }
      },
      deleteSelected: () => {
        if (onDeletePinOverride?.()) return;
        if (reference?.selectedImage) {
          if (lockedReferenceImageIds?.has(reference.selectedImage.id)) return;
          reference.removeImage(reference.selectedImage.id);
        } else editor.deleteSelected();
      },
      clearSelection: () => {
        editor.clearSelection();
        reference?.selectImage(null);
      },
      moveSelectedToBoundary: editor.moveSelectedToBoundary,
      nudge: (dx: number, dy: number) => {
        if (reference?.selectedImage) {
          if (lockedReferenceImageIds?.has(reference.selectedImage.id)) return;
          reference.updateImage(reference.selectedImage.id, { x: reference.selectedImage.x + dx, y: reference.selectedImage.y + dy });
        } else editor.nudgeSelected(dx, dy);
      },
      rotateBy: editor.rotateSelectedBy,
      scaleBy: editor.scaleSelectedBy,
      ratioBy: editor.ratioSelectedBy,
      scrollToSelected: onScrollToSelected
    }),
    [canDeletePin, editor, lockedReferenceImageIds, onDeletePinOverride, onScrollToSelected, reference, redoOverride, setStatus, undoOverride]
  );

  useKeyboardShortcuts(shortcutActions);
}
