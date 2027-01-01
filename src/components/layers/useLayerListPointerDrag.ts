import { useMemo, useRef, type MutableRefObject, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useStableController } from '../../hooks/useStableController';
import type { LayerReorderOptions } from '../../lib/editor/editorLayerDrag';
import type { DecorationGroup } from '../../types/role';
import { createLayerDragGroupQueries } from './layerDragGroupQueries';
import { dragDropStateMatches, reorderOptionsForDragState } from './layerListDragHelpers';
import { canJoinTargetGroup, closestDraggableTarget, dropStateForTarget, type DraggableTarget, type LayerDragState } from './layerListVirtualization';

export function useLayerListPointerDrag(options: {
  scrollRef: RefObject<HTMLDivElement | null>;
  dragStateRef: MutableRefObject<LayerDragState | null>;
  setDragState(next: LayerDragState | null): void;
  draggableTargets: DraggableTarget[];
  groups: DecorationGroup[];
  collapsedGroupIds: ReadonlySet<string>;
  lockedGroupIds?: ReadonlySet<string>;
  onReorder(activeId: string, overId: string, options?: LayerReorderOptions): void;
}) {
  const groupQueries = useMemo(() => createLayerDragGroupQueries(options.groups), [options.groups]);
  const dragPointerIdRef = useRef<number | null>(null);
  const latestPointerYRef = useRef(0);
  const pointerMoveFrameRef = useRef<number | null>(null);
  const autoScrollFrameRef = useRef<number | null>(null);
  const windowListenersAttachedRef = useRef(false);

  return useStableController({ ...options, groupQueries }, get => {
    const updatePointerOver = (clientY: number, viewportRect?: DOMRect) => {
      const { scrollRef, dragStateRef, draggableTargets, groups, groupQueries: queries, collapsedGroupIds, lockedGroupIds, setDragState } = get();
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
        canJoinTargetGroup(currentDrag.activeRowId, target, groups, queries, collapsedGroupIds, lockedGroupIds),
        currentDrag.activeRowId,
        groups,
        queries,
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
    };

    const stopPointerMoveFrame = () => {
      if (pointerMoveFrameRef.current != null) {
        cancelAnimationFrame(pointerMoveFrameRef.current);
        pointerMoveFrameRef.current = null;
      }
    };

    const stopAutoScroll = () => {
      if (autoScrollFrameRef.current != null) {
        cancelAnimationFrame(autoScrollFrameRef.current);
        autoScrollFrameRef.current = null;
      }
    };

    const startAutoScroll = () => {
      if (autoScrollFrameRef.current != null) return;
      const tick = () => {
        const scrollEl = get().scrollRef.current;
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
        if (topDistance < edgeSize) delta = -Math.ceil((edgeSize - topDistance) / 4);
        else if (bottomDistance < edgeSize) delta = Math.ceil((edgeSize - bottomDistance) / 4);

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
        updatePointerOver(y, rect);
        autoScrollFrameRef.current = requestAnimationFrame(tick);
      };
      autoScrollFrameRef.current = requestAnimationFrame(tick);
    };

    const flushPointerMove = () => {
      stopPointerMoveFrame();
      if (dragPointerIdRef.current != null) {
        updatePointerOver(latestPointerYRef.current);
      }
    };

    const schedulePointerMove = () => {
      if (pointerMoveFrameRef.current != null) return;
      pointerMoveFrameRef.current = requestAnimationFrame(() => {
        pointerMoveFrameRef.current = null;
        if (dragPointerIdRef.current == null) return;
        updatePointerOver(latestPointerYRef.current);
        startAutoScroll();
      });
    };

    const handleWindowPointerMove = (event: PointerEvent) => {
      if (dragPointerIdRef.current !== event.pointerId) return;
      if (event.pointerType === 'mouse' && event.buttons === 0) {
        latestPointerYRef.current = event.clientY;
        finishPointerDrag(true);
        return;
      }
      event.preventDefault();
      latestPointerYRef.current = event.clientY;
      schedulePointerMove();
    };

    const handleWindowPointerUp = (event: PointerEvent) => {
      if (dragPointerIdRef.current !== event.pointerId) return;
      event.preventDefault();
      latestPointerYRef.current = event.clientY;
      finishPointerDrag(true);
    };

    const handleWindowPointerCancel = (event: PointerEvent) => {
      if (dragPointerIdRef.current !== event.pointerId) return;
      finishPointerDrag(false);
    };

    const handleWindowBlur = () => {
      finishPointerDrag(false);
    };

    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finishPointerDrag(false);
    };

    const detachWindowListeners = () => {
      if (!windowListenersAttachedRef.current) return;
      windowListenersAttachedRef.current = false;
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerCancel);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('keydown', handleWindowKeyDown, true);
    };

    const attachWindowListeners = () => {
      if (windowListenersAttachedRef.current) return;
      windowListenersAttachedRef.current = true;
      window.addEventListener('pointermove', handleWindowPointerMove, { passive: false });
      window.addEventListener('pointerup', handleWindowPointerUp, { passive: false });
      window.addEventListener('pointercancel', handleWindowPointerCancel);
      window.addEventListener('blur', handleWindowBlur);
      window.addEventListener('keydown', handleWindowKeyDown, true);
    };

    const stopPointerDragEffects = () => {
      stopPointerMoveFrame();
      stopAutoScroll();
      detachWindowListeners();
    };

    const finishPointerDrag = (commit: boolean) => {
      if (commit) flushPointerMove();
      stopPointerDragEffects();
      dragPointerIdRef.current = null;

      const { dragStateRef, setDragState, onReorder } = get();
      const current = dragStateRef.current;
      dragStateRef.current = null;
      setDragState(null);
      if (commit && current && current.activeRowId !== current.overRowId) {
        onReorder(current.activeRowId, current.overRowId, reorderOptionsForDragState(current));
      }
    };

    return {
      startPointerDrag(rowId: string, event: ReactPointerEvent<HTMLButtonElement>) {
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
        const { dragStateRef, setDragState } = get();
        dragStateRef.current = next;
        attachWindowListeners();
        setDragState(next);
      },
      cancelPointerDrag() {
        finishPointerDrag(false);
      },
      stopPointerDragEffects
    };
  });
}
