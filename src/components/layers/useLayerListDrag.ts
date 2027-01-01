import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react';
import { useStableController } from '../../hooks/useStableController';
import type { LayerReorderOptions } from '../../lib/editor/editorLayerDrag';
import type { DecorationGroup } from '../../types/role';
import { insertionIndicatorTopForDrag, joinTargetGroupIdForDrag } from './layerListDragHelpers';
import type { DraggableTarget, LayerDragState, VirtualLayerRow } from './layerListVirtualization';
import { useLayerListDragKeyboard } from './useLayerListDragKeyboard';
import { useLayerListPointerDrag } from './useLayerListPointerDrag';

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

export function useLayerListDrag(options: UseLayerListDragOptions) {
  const { scrollRef, virtualRows, offsets, heights, rowIndexById, draggableTargets, groups, collapsedGroupIds, lockedGroupIds, isRowLocked, onReorder } =
    options;
  const [dragState, setDragStateRaw] = useState<LayerDragState | null>(null);
  const dragStateRef = useRef<LayerDragState | null>(null);

  const core = useStableController({ scrollRef, rowIndexById, offsets, heights }, get => ({
    setDragState(next: LayerDragState | null | ((current: LayerDragState | null) => LayerDragState | null)) {
      if (typeof next === 'function') {
        setDragStateRaw(current => {
          const resolved = next(current);
          dragStateRef.current = resolved;
          return resolved;
        });
      } else {
        dragStateRef.current = next;
        setDragStateRaw(next);
      }
    },
    scrollRowIntoView(rowId: string) {
      const { scrollRef: sRef, rowIndexById: idxMap, offsets: offs, heights: hts } = get();
      const scrollEl = sRef.current;
      if (!scrollEl) return;
      const index = idxMap.get(rowId) ?? -1;
      if (index < 0) return;
      const top = offs[index];
      const bottom = top + hts[index];
      if (top < scrollEl.scrollTop) scrollEl.scrollTop = top;
      else if (bottom > scrollEl.scrollTop + scrollEl.clientHeight) scrollEl.scrollTop = bottom - scrollEl.clientHeight;
    }
  }));

  const pointerDrag = useLayerListPointerDrag({
    scrollRef,
    dragStateRef,
    setDragState: core.setDragState,
    draggableTargets,
    groups,
    collapsedGroupIds,
    lockedGroupIds,
    onReorder
  });

  const keyboardDrag = useLayerListDragKeyboard({
    dragStateRef,
    setDragState: core.setDragState,
    virtualRows,
    rowIndexById,
    scrollRowIntoView: core.scrollRowIntoView,
    onReorder
  });

  const handlers = useStableController({ isRowLocked, pointerDrag, keyboardDrag }, get => ({
    handleDragPointerDown(rowId: string, event: ReactPointerEvent<HTMLButtonElement>) {
      const { isRowLocked: lockedFn, pointerDrag: pd } = get();
      if (lockedFn?.(rowId)) return;
      pd.startPointerDrag(rowId, event);
    },
    handleDragKeyDown(rowId: string, event: ReactKeyboardEvent<HTMLButtonElement>) {
      const { isRowLocked: lockedFn, pointerDrag: pd, keyboardDrag: kd } = get();
      if (event.defaultPrevented || lockedFn?.(rowId)) return;
      const currentDrag = dragStateRef.current;
      if (!currentDrag) {
        if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          kd.startKeyboardDrag(rowId);
        }
        return;
      }
      if (currentDrag.mode === 'pointer') {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          pd.cancelPointerDrag();
        }
        return;
      }
      if (currentDrag.activeRowId !== rowId) return;
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        kd.moveKeyboardTarget(-1);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        kd.moveKeyboardTarget(1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        kd.commitKeyboardDrag();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        kd.cancelKeyboardDrag();
      }
    }
  }));

  const insertionIndicatorTop = insertionIndicatorTopForDrag({ dragState, rowIndexById, offsets, heights });
  const joinTargetGroupId = joinTargetGroupIdForDrag(dragState);

  useEffect(() => {
    if (!dragState) return;
    if (!isRowLocked?.(dragState.activeRowId) && rowIndexById.has(dragState.activeRowId)) return;
    if (dragState.mode === 'pointer') pointerDrag.cancelPointerDrag();
    else keyboardDrag.cancelKeyboardDrag();
  }, [dragState, isRowLocked, keyboardDrag, pointerDrag, rowIndexById]);

  useEffect(() => {
    if (dragState?.mode !== 'keyboard') return;
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        keyboardDrag.moveKeyboardTarget(-1);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        keyboardDrag.moveKeyboardTarget(1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        keyboardDrag.commitKeyboardDrag();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        keyboardDrag.cancelKeyboardDrag();
      }
    };
    const handleCancelExternal = () => keyboardDrag.cancelKeyboardDrag();
    window.addEventListener('keydown', handleWindowKeyDown, true);
    window.addEventListener('blur', handleCancelExternal);
    window.addEventListener('pointerdown', handleCancelExternal, true);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
      window.removeEventListener('blur', handleCancelExternal);
      window.removeEventListener('pointerdown', handleCancelExternal, true);
    };
  }, [dragState?.mode, keyboardDrag]);

  useEffect(() => {
    return () => pointerDrag.stopPointerDragEffects();
  }, [pointerDrag]);

  return {
    dragState,
    insertionIndicatorTop,
    joinTargetGroupId,
    handleDragPointerDown: handlers.handleDragPointerDown,
    handleDragKeyDown: handlers.handleDragKeyDown
  };
}
