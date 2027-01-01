import type { CollabCursorPoint } from '../../types/collab';
import type { StagePointerPosition, StageRuntimeRefs } from './types';

export interface StagePointerSchedulerCallbacks {
  onApplyMove(position: StagePointerPosition, cursor?: CollabCursorPoint | null): boolean;
  onApplyHover(position: StagePointerPosition): void;
}

export function createStagePointerScheduler(
  refs: StageRuntimeRefs,
  callbacks: StagePointerSchedulerCallbacks
) {
  let pendingDragCursor: CollabCursorPoint | null | undefined;
  let pendingMove: StagePointerPosition | null = null;
  let moveRafId = 0;
  let pendingHover: StagePointerPosition | null = null;
  let hoverRafId = 0;
  let pendingSelectRafId = 0;
  let pendingSelectQueue: Array<{ id: string; additive: boolean }> = [];
  let selectionBeforeQueue: string[] | null = null;

  const cancelHover = () => {
    if (hoverRafId) cancelAnimationFrame(hoverRafId);
    hoverRafId = 0;
    pendingHover = null;
  };

  const scheduleHover = (position: StagePointerPosition) => {
    pendingHover = position;
    if (!hoverRafId) {
      hoverRafId = requestAnimationFrame(() => {
        hoverRafId = 0;
        const next = pendingHover;
        pendingHover = null;
        if (next) callbacks.onApplyHover(next);
      });
    }
  };

  const cancelMove = () => {
    if (moveRafId) cancelAnimationFrame(moveRafId);
    moveRafId = 0;
    pendingMove = null;
    pendingDragCursor = undefined;
  };

  const flushMove = (latestPosition?: StagePointerPosition): boolean => {
    if (latestPosition) pendingMove = latestPosition;
    if (moveRafId) cancelAnimationFrame(moveRafId);
    moveRafId = 0;

    const position = pendingMove;
    pendingMove = null;
    pendingDragCursor = undefined;
    return position ? callbacks.onApplyMove(position) : false;
  };

  const scheduleMove = (position: StagePointerPosition, cursor?: CollabCursorPoint) => {
    pendingMove = position;
    pendingDragCursor = cursor;
    if (!moveRafId) {
      moveRafId = requestAnimationFrame(() => {
        moveRafId = 0;
        const next = pendingMove;
        pendingMove = null;
        const latestCursor = pendingDragCursor;
        pendingDragCursor = undefined;
        if (next) callbacks.onApplyMove(next, latestCursor);
      });
    }
  };

  const clearPendingDragCursor = () => {
    pendingDragCursor = undefined;
  };

  const cancelSelect = () => {
    if (pendingSelectRafId) cancelAnimationFrame(pendingSelectRafId);
    pendingSelectRafId = 0;
    pendingSelectQueue = [];
    if (selectionBeforeQueue !== null) {
      refs.selectedIdsRef.current = selectionBeforeQueue;
      selectionBeforeQueue = null;
    }
  };

  const scheduleSelect = (id: string, additive: boolean, previousSelection: string[]) => {
    if (pendingSelectQueue.length === 0 && selectionBeforeQueue === null) {
      selectionBeforeQueue = previousSelection;
    }
    if (!additive) {
      pendingSelectQueue = [{ id, additive: false }];
    } else {
      pendingSelectQueue.push({ id, additive: true });
    }
    if (!pendingSelectRafId) {
      pendingSelectRafId = requestAnimationFrame(() => {
        pendingSelectRafId = 0;
        const queued = pendingSelectQueue;
        pendingSelectQueue = [];
        selectionBeforeQueue = null;
        for (const item of queued) {
          refs.callbacksRef.current.onSelectDecoration?.(item.id, item.additive);
        }
      });
    }
  };

  const dispose = () => {
    cancelHover();
    cancelSelect();
    cancelMove();
  };

  return {
    cancelHover,
    scheduleHover,
    cancelMove,
    flushMove,
    scheduleMove,
    clearPendingDragCursor,
    cancelSelect,
    scheduleSelect,
    dispose
  };
}
