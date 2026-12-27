import { useCommittedRef } from '../../hooks/useCommittedRef';
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react';
import type { DecorationGroup } from '../../types/role';
import type { LayerReorderOptions } from '../../lib/editor/editorLayerDrag';
import { createLayerDragGroupQueries } from './layerDragGroupQueries';
import {
  canJoinTargetGroup,
  closestDraggableTarget,
  dropStateForTarget,
  type DraggableTarget,
  type LayerDragState
} from './layerListVirtualization';
import {
  dragDropStateMatches,
  reorderOptionsForDragState
} from './layerListDragHelpers';

export function useLayerListPointerDrag({
  scrollRef,
  dragStateRef,
  setDragState,
  draggableTargets,
  groups,
  collapsedGroupIds,
  lockedGroupIds,
  onReorder
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  dragStateRef: MutableRefObject<LayerDragState | null>;
  setDragState(next: LayerDragState | null): void;
  draggableTargets: DraggableTarget[];
  groups: DecorationGroup[];
  collapsedGroupIds: ReadonlySet<string>;
  lockedGroupIds?: ReadonlySet<string>;
  onReorder(activeId: string, overId: string, options?: LayerReorderOptions): void;
}) {
  const groupQueries = useMemo(() => createLayerDragGroupQueries(groups), [groups]);
  const dragPointerIdRef = useRef<number | null>(null);
  const latestPointerYRef = useRef(0);
  const pointerMoveFrameRef = useRef<number | null>(null);
  const autoScrollFrameRef = useRef<number | null>(null);

  const updatePointerOver = useCallback(
    (clientY: number, viewportRect?: DOMRect) => {
      const scrollEl = scrollRef.current;
      const currentDrag = dragStateRef.current;
      if (!scrollEl || !currentDrag) return;

      const rect = viewportRect ?? scrollEl.getBoundingClientRect();
      const virtualY = clientY - rect.top + scrollEl.scrollTop;
      const target = closestDraggableTarget(draggableTargets, virtualY);
      if (!target) return;

      const dropState = dropStateForTarget(
        target,
        virtualY,
        'pointer',
        canJoinTargetGroup(currentDrag.activeRowId, target, groups, groupQueries, collapsedGroupIds, lockedGroupIds),
        currentDrag.activeRowId,
        groups,
        groupQueries,
        collapsedGroupIds,
        lockedGroupIds
      );
      if (dragDropStateMatches(currentDrag, dropState)) return;

      const next: LayerDragState = {
        ...currentDrag,
        overRowId: dropState.overRowId,
        intent: dropState.intent,
        placement: dropState.placement,
        joinGroupId: dropState.joinGroupId,
        parentGroupId: dropState.parentGroupId,
        anchorGroupId: dropState.anchorGroupId
      };
      dragStateRef.current = next;
      setDragState(next);
    },
    [collapsedGroupIds, dragStateRef, draggableTargets, groupQueries, groups, lockedGroupIds, scrollRef, setDragState]
  );

  const updatePointerOverRef = useCommittedRef(updatePointerOver);

  const stopPointerMoveFrame = useCallback(() => {
    if (pointerMoveFrameRef.current != null) {
      cancelAnimationFrame(pointerMoveFrameRef.current);
      pointerMoveFrameRef.current = null;
    }
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current != null) {
      cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = null;
    }
  }, []);

  const startAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current != null) return;

    const tick = () => {
      const scrollEl = scrollRef.current;
      if (!scrollEl || dragPointerIdRef.current == null) {
        autoScrollFrameRef.current = null;
        return;
      }

      const rect = scrollEl.getBoundingClientRect();
      const y = latestPointerYRef.current;
      const edgeSize = Math.min(64, rect.height / 3);
      const topDistance = y - rect.top;
      const bottomDistance = rect.bottom - y;
      let delta = 0;

      if (topDistance < edgeSize) {
        delta = -Math.ceil((edgeSize - topDistance) / 4);
      } else if (bottomDistance < edgeSize) {
        delta = Math.ceil((edgeSize - bottomDistance) / 4);
      }

      if (delta === 0) {
        autoScrollFrameRef.current = null;
        return;
      }

      const previousScrollTop = scrollEl.scrollTop;
      scrollEl.scrollTop += delta;
      if (scrollEl.scrollTop === previousScrollTop) {
        autoScrollFrameRef.current = null;
        return;
      }
      updatePointerOverRef.current(y, rect);
      autoScrollFrameRef.current = requestAnimationFrame(tick);
    };

    autoScrollFrameRef.current = requestAnimationFrame(tick);
  }, [scrollRef]);

  const flushPointerMove = useCallback(() => {
    stopPointerMoveFrame();
    if (dragPointerIdRef.current != null) {
      updatePointerOverRef.current(latestPointerYRef.current);
    }
  }, [stopPointerMoveFrame]);

  const schedulePointerMove = useCallback(() => {
    if (pointerMoveFrameRef.current != null) return;
    pointerMoveFrameRef.current = requestAnimationFrame(() => {
      pointerMoveFrameRef.current = null;
      if (dragPointerIdRef.current == null) return;
      updatePointerOverRef.current(latestPointerYRef.current);
      startAutoScroll();
    });
  }, [startAutoScroll]);

  const windowListenersAttachedRef = useRef(false);
  const finishPointerDragRef = useRef<(commit: boolean) => void>(() => {});

  const handleWindowPointerMove = useCallback(
    (event: PointerEvent) => {
      if (dragPointerIdRef.current !== event.pointerId) return;
      if (event.pointerType === 'mouse' && event.buttons === 0) {
        latestPointerYRef.current = event.clientY;
        finishPointerDragRef.current(true);
        return;
      }
      event.preventDefault();
      latestPointerYRef.current = event.clientY;
      schedulePointerMove();
    },
    [schedulePointerMove]
  );

  const handleWindowPointerUp = useCallback((event: PointerEvent) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    event.preventDefault();
    latestPointerYRef.current = event.clientY;
    finishPointerDragRef.current(true);
  }, []);

  const handleWindowPointerCancel = useCallback((event: PointerEvent) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    finishPointerDragRef.current(false);
  }, []);

  const handleWindowBlur = useCallback(() => {
    finishPointerDragRef.current(false);
  }, []);

  const handleWindowKeyDown = useCallback((event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finishPointerDragRef.current(false);
  }, []);

  const detachWindowListeners = useCallback(() => {
    if (!windowListenersAttachedRef.current) return;
    windowListenersAttachedRef.current = false;
    window.removeEventListener('pointermove', handleWindowPointerMove);
    window.removeEventListener('pointerup', handleWindowPointerUp);
    window.removeEventListener('pointercancel', handleWindowPointerCancel);
    window.removeEventListener('blur', handleWindowBlur);
    window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [handleWindowBlur, handleWindowKeyDown, handleWindowPointerCancel, handleWindowPointerMove, handleWindowPointerUp]);

  const attachWindowListeners = useCallback(() => {
    if (windowListenersAttachedRef.current) return;
    windowListenersAttachedRef.current = true;
    window.addEventListener('pointermove', handleWindowPointerMove, { passive: false });
    window.addEventListener('pointerup', handleWindowPointerUp, { passive: false });
    window.addEventListener('pointercancel', handleWindowPointerCancel);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('keydown', handleWindowKeyDown, true);
  }, [handleWindowBlur, handleWindowKeyDown, handleWindowPointerCancel, handleWindowPointerMove, handleWindowPointerUp]);

  const stopPointerDragEffects = useCallback(() => {
    stopPointerMoveFrame();
    stopAutoScroll();
    detachWindowListeners();
  }, [detachWindowListeners, stopAutoScroll, stopPointerMoveFrame]);

  const finishPointerDrag = useCallback(
    (commit: boolean) => {
      if (commit) flushPointerMove();
      stopPointerDragEffects();
      dragPointerIdRef.current = null;

      const current = dragStateRef.current;
      dragStateRef.current = null;
      setDragState(null);
      if (commit && current && current.activeRowId !== current.overRowId) {
        onReorder(current.activeRowId, current.overRowId, reorderOptionsForDragState(current));
      }
    },
    [dragStateRef, flushPointerMove, onReorder, setDragState, stopPointerDragEffects]
  );
  useLayoutEffect(() => { finishPointerDragRef.current = finishPointerDrag; }, [finishPointerDrag]);

  const startPointerDrag = useCallback(
    (rowId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      stopPointerDragEffects();
      dragPointerIdRef.current = event.pointerId;
      latestPointerYRef.current = event.clientY;
      const next: LayerDragState = {
        activeRowId: rowId,
        overRowId: rowId,
        mode: 'pointer',
        intent: 'sort'
      };
      dragStateRef.current = next;
      attachWindowListeners();
      setDragState(next);
    },
    [attachWindowListeners, dragStateRef, setDragState, stopPointerDragEffects]
  );

  const cancelPointerDrag = useCallback(() => {
    finishPointerDrag(false);
  }, [finishPointerDrag]);

  return {
    startPointerDrag,
    cancelPointerDrag,
    stopPointerDragEffects
  };
}
