import { useCallback, useEffect, useRef } from 'react';
import { t } from '../../i18n';
import type { useRoleEditor } from '../../hooks/useRoleEditor';
import { useReferenceImageLayers } from '../../hooks/useReferenceImageLayers';

type EditorApi = ReturnType<typeof useRoleEditor>;
export type HistorySource = 'role' | 'image' | 'pin';

const TIMELINE_LIMIT = 250;

export function resolveHistorySource(
  preferred: HistorySource,
  roleAvailable: boolean,
  imageAvailable: boolean,
  pinAvailable = false
): HistorySource | null {
  const order: HistorySource[] =
    preferred === 'pin'
      ? ['pin', 'role', 'image']
      : preferred === 'image'
        ? ['image', 'role', 'pin']
        : ['role', 'image', 'pin'];
  for (const source of order) {
    if (source === 'role' && roleAvailable) return 'role';
    if (source === 'image' && imageAvailable) return 'image';
    if (source === 'pin' && pinAvailable) return 'pin';
  }
  return null;
}

export function popChronologicalHistorySource(
  timeline: HistorySource[],
  availability: Record<HistorySource, boolean>,
  fallbackPreferred: HistorySource
): HistorySource | null {
  while (timeline.length > 0) {
    const source = timeline.pop()!;
    if (availability[source]) return source;
  }
  return resolveHistorySource(
    fallbackPreferred,
    availability.role,
    availability.image,
    availability.pin
  );
}

export interface PinHistoryController {
  canUndo: boolean;
  canRedo: boolean;
  mutationVersion: number;
  undo(): void;
  redo(): void;
  clearRedo(): void;
}

interface UseEditorSessionControllerOptions {
  editor: EditorApi;
  setStatus(message: string): void;
  pinHistory?: PinHistoryController;
}

export function useEditorSessionController({
  editor,
  setStatus,
  pinHistory
}: UseEditorSessionControllerOptions) {
  const historySourceRef = useRef<HistorySource>('role');
  const undoTimelineRef = useRef<HistorySource[]>([]);
  const redoTimelineRef = useRef<HistorySource[]>([]);
  const previousRoleRef = useRef(editor.role);
  const previousPinMutationVersionRef = useRef(pinHistory?.mutationVersion ?? 0);

  const recordTimelineMutation = useCallback((source: HistorySource) => {
    historySourceRef.current = source;
    undoTimelineRef.current = [...undoTimelineRef.current, source].slice(-TIMELINE_LIMIT);
    redoTimelineRef.current = [];
  }, []);

  const markImageMutation = useCallback(() => {
    recordTimelineMutation('image');
    editor.clearRedo();
    pinHistory?.clearRedo();
  }, [editor.clearRedo, pinHistory?.clearRedo, recordTimelineMutation]);

  const reference = useReferenceImageLayers({
    positionRange: editor.role.positionRange,
    onMutation: markImageMutation
  });

  useEffect(() => {
    if (previousRoleRef.current === editor.role) return;
    previousRoleRef.current = editor.role;
    recordTimelineMutation('role');
    reference.clearRedo();
    pinHistory?.clearRedo();
  }, [editor.role, pinHistory?.clearRedo, recordTimelineMutation, reference.clearRedo]);

  const pinMutationVersion = pinHistory?.mutationVersion ?? 0;
  useEffect(() => {
    if (previousPinMutationVersionRef.current === pinMutationVersion) return;
    previousPinMutationVersionRef.current = pinMutationVersion;
    recordTimelineMutation('pin');
    editor.clearRedo();
    reference.clearRedo();
  }, [editor.clearRedo, pinMutationVersion, recordTimelineMutation, reference.clearRedo]);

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
    const source = popChronologicalHistorySource(
      undoTimelineRef.current,
      {
        role: editor.canUndo,
        image: reference.canUndo,
        pin: Boolean(pinHistory?.canUndo)
      },
      historySourceRef.current
    );
    if (!source) return;
    redoTimelineRef.current = [...redoTimelineRef.current, source].slice(-TIMELINE_LIMIT);
    historySourceRef.current = source;
    if (source === 'role') editor.undo();
    else if (source === 'image') reference.undo();
    else if (source === 'pin') pinHistory?.undo();
  }, [editor.canUndo, editor.undo, pinHistory, reference.canUndo, reference.undo]);

  const redo = useCallback(() => {
    const source = popChronologicalHistorySource(
      redoTimelineRef.current,
      {
        role: editor.canRedo,
        image: reference.canRedo,
        pin: Boolean(pinHistory?.canRedo)
      },
      historySourceRef.current
    );
    if (!source) return;
    undoTimelineRef.current = [...undoTimelineRef.current, source].slice(-TIMELINE_LIMIT);
    historySourceRef.current = source;
    if (source === 'role') editor.redo();
    else if (source === 'image') reference.redo();
    else if (source === 'pin') pinHistory?.redo();
  }, [editor.canRedo, editor.redo, pinHistory, reference.canRedo, reference.redo]);

  const importRole = useCallback((nextRole: Parameters<EditorApi['importRole']>[0]) => {
    reference.clear();
    undoTimelineRef.current = [];
    redoTimelineRef.current = [];
    historySourceRef.current = 'role';
    editor.importRole(nextRole);
  }, [editor.importRole, reference.clear]);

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
    canUndo: editor.canUndo || reference.canUndo || Boolean(pinHistory?.canUndo),
    canRedo: editor.canRedo || reference.canRedo || Boolean(pinHistory?.canRedo),
    undo,
    redo
  };
}
