import { useCommittedRef } from '../../hooks/useCommittedRef';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react';
import type { DecorationGroup } from '../../types/role';
import type { LayerReorderOptions } from '../../lib/editor/editorLayerDrag';
import {
  type DraggableTarget,
  type LayerDragState,
  type VirtualLayerRow
} from './layerListVirtualization';
import {
  insertionIndicatorTopForDrag,
  joinTargetGroupIdForDrag
} from './layerListDragHelpers';
import { useLayerListPointerDrag } from './useLayerListPointerDrag';
import { useLayerListDragKeyboard } from './useLayerListDragKeyboard';

interface UseLayerListDragOptions {
  scrollRef: RefObject<HTMLDivElement | null>;
  virtualRows: VirtualLayerRow[];
  offsets: number[];
  heights: number[];
  rowIndexById: Map<string, number>;
  draggableTargets: DraggableTarget[];
  groups: DecorationGroup[];
  collapsedGroupIds: ReadonlySet<string>;
  lockedGroupIds?: ReadonlySet<string>;
  isRowLocked?(rowId: string): boolean;
  onReorder(activeId: string, overId: string, options?: LayerReorderOptions): void;
}

export function useLayerListDrag({
  scrollRef,
  virtualRows,
  offsets,
  heights,
  rowIndexById,
  draggableTargets,
  groups,
  collapsedGroupIds,
  lockedGroupIds,
  isRowLocked,
  onReorder
}: UseLayerListDragOptions) {
  const [dragState, setDragStateRaw] = useState<LayerDragState | null>(null);
  const dragStateRef = useRef<LayerDragState | null>(null);
  const setDragState = useCallback(
    (next: LayerDragState | null | ((current: LayerDragState | null) => LayerDragState | null)) => {
      if (typeof next === 'function') {
        setDragStateRaw((current) => {
          const resolved = next(current);
          dragStateRef.current = resolved;
          return resolved;
        });
      } else {
        dragStateRef.current = next;
        setDragStateRaw(next);
      }
    },
    []
  );

  const scrollRowIntoView = useCallback(
    (rowId: string) => {
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const index = rowIndexById.get(rowId) ?? -1;
      if (index < 0) return;
      const top = offsets[index];
      const bottom = top + heights[index];
      if (top < scrollEl.scrollTop) {
        scrollEl.scrollTop = top;
      } else if (bottom > scrollEl.scrollTop + scrollEl.clientHeight) {
        scrollEl.scrollTop = bottom - scrollEl.clientHeight;
      }
    },
    [heights, offsets, rowIndexById, scrollRef]
  );

  const {
    startPointerDrag,
    cancelPointerDrag,
    stopPointerDragEffects
  } = useLayerListPointerDrag({
    scrollRef,
    dragStateRef,
    setDragState,
    draggableTargets,
    groups,
    collapsedGroupIds,
    lockedGroupIds,
    onReorder
  });

  const {
    startKeyboardDrag,
    cancelKeyboardDrag,
    commitKeyboardDrag,
    moveKeyboardTarget
  } = useLayerListDragKeyboard({
    dragStateRef,
    setDragState,
    virtualRows,
    rowIndexById,
    scrollRowIntoView,
    onReorder
  });

  const dragActionsRef = useCommittedRef({
    isRowLocked,
    startPointerDrag,
    startKeyboardDrag,
    cancelPointerDrag,
    cancelKeyboardDrag,
    commitKeyboardDrag,
    moveKeyboardTarget
  });

  const handleDragPointerDown = useCallback(
    (rowId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
      const actions = dragActionsRef.current;
      if (actions.isRowLocked?.(rowId)) return;
      actions.startPointerDrag(rowId, event);
    },
    []
  );

  const handleDragKeyDown = useCallback(
    (rowId: string, event: ReactKeyboardEvent<HTMLButtonElement>) => {
      const actions = dragActionsRef.current;
      if (event.defaultPrevented || actions.isRowLocked?.(rowId)) return;
      const currentDrag = dragStateRef.current;
      if (!currentDrag) {
        if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          actions.startKeyboardDrag(rowId);
        }
        return;
      }

      if (currentDrag.mode === 'pointer') {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          actions.cancelPointerDrag();
        }
        return;
      }

      if (currentDrag.activeRowId !== rowId) return;
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        actions.moveKeyboardTarget(-1);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        actions.moveKeyboardTarget(1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        actions.commitKeyboardDrag();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        actions.cancelKeyboardDrag();
      }
    },
    []
  );

  const insertionIndicatorTop = useMemo(() => {
    return insertionIndicatorTopForDrag({ dragState, rowIndexById, offsets, heights });
  }, [dragState, heights, offsets, rowIndexById]);

  const joinTargetGroupId = joinTargetGroupIdForDrag(dragState);

  useEffect(() => {
    if (!dragState) return;
    if (!isRowLocked?.(dragState.activeRowId) && rowIndexById.has(dragState.activeRowId)) return;
    if (dragState.mode === 'pointer') cancelPointerDrag();
    else cancelKeyboardDrag();
  }, [cancelKeyboardDrag, cancelPointerDrag, dragState, isRowLocked, rowIndexById]);

  useEffect(() => {
    if (dragState?.mode !== 'keyboard') return;
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        moveKeyboardTarget(-1);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        moveKeyboardTarget(1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        commitKeyboardDrag();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelKeyboardDrag();
      }
    };
    const handleCancelExternal = () => {
      cancelKeyboardDrag();
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    window.addEventListener('blur', handleCancelExternal);
    window.addEventListener('pointerdown', handleCancelExternal, true);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
      window.removeEventListener('blur', handleCancelExternal);
      window.removeEventListener('pointerdown', handleCancelExternal, true);
    };
  }, [cancelKeyboardDrag, commitKeyboardDrag, dragState?.mode, moveKeyboardTarget]);

  useEffect(() => {
    return () => stopPointerDragEffects();
  }, [stopPointerDragEffects]);

  return {
    dragState,
    insertionIndicatorTop,
    joinTargetGroupId,
    handleDragPointerDown,
    handleDragKeyDown
  };
}
