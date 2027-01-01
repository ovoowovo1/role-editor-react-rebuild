import type { MutableRefObject } from 'react';
import { useStableController } from '../../hooks/useStableController';
import type { LayerDropPlacement, LayerReorderOptions } from '../../lib/editor/editorLayerDrag';
import { reorderOptionsForDragState } from './layerListDragHelpers';
import { isReferenceImageRowId, type LayerDragState, nextDraggableRowId, type VirtualLayerRow } from './layerListVirtualization';

export function useLayerListDragKeyboard(options: {
  dragStateRef: MutableRefObject<LayerDragState | null>;
  setDragState(next: LayerDragState | null): void;
  virtualRows: VirtualLayerRow[];
  rowIndexById: Map<string, number>;
  scrollRowIntoView(rowId: string): void;
  onReorder(activeId: string, overId: string, options?: LayerReorderOptions): void;
}) {
  return useStableController(options, get => ({
    startKeyboardDrag(rowId: string) {
      const { dragStateRef, setDragState, scrollRowIntoView } = get();
      const next = { activeRowId: rowId, overRowId: rowId, mode: 'keyboard' as const, intent: 'sort' as const };
      dragStateRef.current = next;
      setDragState(next);
      scrollRowIntoView(rowId);
    },
    cancelKeyboardDrag() {
      const { dragStateRef, setDragState } = get();
      dragStateRef.current = null;
      setDragState(null);
    },
    commitKeyboardDrag() {
      const { dragStateRef, setDragState, onReorder } = get();
      const current = dragStateRef.current;
      dragStateRef.current = null;
      setDragState(null);
      if (current && current.activeRowId !== current.overRowId) {
        onReorder(current.activeRowId, current.overRowId, reorderOptionsForDragState(current));
      }
    },
    moveKeyboardTarget(direction: 1 | -1) {
      const { dragStateRef, rowIndexById, virtualRows, setDragState, scrollRowIntoView } = get();
      const current = dragStateRef.current;
      if (!current) return;
      const currentIndex = rowIndexById.get(current.overRowId) ?? -1;
      const nextRowId = nextDraggableRowId(virtualRows, currentIndex, direction);
      if (!nextRowId) return;
      const next = {
        ...current,
        overRowId: nextRowId,
        intent: 'sort' as const,
        placement: (isReferenceImageRowId(current.activeRowId) ? (direction === 1 ? 'after' : 'before') : undefined) as LayerDropPlacement | undefined,
        joinGroupId: undefined,
        parentGroupId: undefined,
        anchorGroupId: undefined
      };
      dragStateRef.current = next;
      setDragState(next);
      scrollRowIntoView(nextRowId);
    }
  }));
}
