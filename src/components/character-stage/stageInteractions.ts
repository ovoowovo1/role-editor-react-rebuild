import type { CollabCursorPoint } from '../../types/collab';
import type { FederatedPointerEvent } from 'pixi.js';
import type { RoleDocument } from '../../types/role';
import {
  appendBrushFillPoint,
  beginBrushFillDraw,
  commitBrushFillDraw
} from './brushFillInteractions';
import {
  beginPinOutlinePointerDown,
  commitPinOutlinePointerUp,
  updatePinOutlineHover,
  updatePinOutlinePointerMove
} from './pinOutlineInteractions';
import {
  beginDecorationDrag,
  commitDecorationDrag,
  updateDecorationDrag
} from './dragInteractions';
import { createHeadOccluder, hitTestDecorationAt } from './decorationHitIndex';
import {
  beginMarqueeSelection,
  commitMarqueeSelection,
  drawMarqueeSelectionBox,
  updateMarqueeSelection,
  type MarqueeSelectionState
} from './marqueeInteractions';
import { ensureDecorationHitIndex } from './sceneSync';
import { clearStageDecorationHover, syncHoverHighlight } from './selectionControllerSync';
import type { StagePointerPosition, StageRuntimeRefs, StageSceneState } from './types';

export { beginDecorationDrag } from './dragInteractions';

const CLICK_MOVE_TOLERANCE_SQUARED = 4 ** 2;
const HIT_TOLERANCE_SCREEN_PX = 4.5;
const SELECTED_GLOW_PAD_SCREEN_PX = 4;

function pointerPosition(event: FederatedPointerEvent): StagePointerPosition {
  return { x: event.global.x, y: event.global.y };
}

function isUnselectedReferenceImageTarget(
  scene: StageSceneState | null,
  selectedReferenceImageId: string | null,
  target: unknown
): boolean {
  if (!scene?.referenceImageDisplays || !target) return false;
  for (const [id, record] of scene.referenceImageDisplays) {
    if (record.container === target) {
      return id !== selectedReferenceImageId;
    }
  }
  return false;
}

const selectedIdsSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();
function getSelectedIdsSet(selectedIds: readonly string[]): ReadonlySet<string> {
  let cached = selectedIdsSetCache.get(selectedIds);
  if (!cached) {
    cached = new Set(selectedIds);
    selectedIdsSetCache.set(selectedIds, cached);
  }
  return cached;
}

function hitTestStageDecoration(
  scene: StageSceneState,
  role: RoleDocument,
  global: StagePointerPosition,
  selectedIds?: readonly string[],
  excludedIds?: ReadonlySet<string>
): string | null {
  const local = scene.disguiseRoot.toLocal(global);
  const wt = scene.disguiseRoot.worldTransform;
  const disguiseScale = wt ? Math.hypot(wt.a, wt.b) : 1;
  const toleranceRadius = disguiseScale > 1e-6
    ? HIT_TOLERANCE_SCREEN_PX / disguiseScale
    : HIT_TOLERANCE_SCREEN_PX;
  const selectedBoundsPadding = disguiseScale > 1e-6
    ? SELECTED_GLOW_PAD_SCREEN_PX / disguiseScale
    : SELECTED_GLOW_PAD_SCREEN_PX;
  const headOccluder = createHeadOccluder(scene.headLayerClip, scene.disguiseRoot);
  return hitTestDecorationAt(
    ensureDecorationHitIndex(scene, role),
    local.x,
    local.y,
    { toleranceRadius, headOccluder, selectedIds, selectedBoundsPadding, excludedIds }
  );
}

export function createStagePointerHandlers(
  refs: StageRuntimeRefs,
  onRenderRequest?: () => void,
  combineDragPresence = true
) {
  let pointerDown: { x: number; y: number; pointerId: number; emptyStageTarget: boolean } | null = null;
  // The toolbar can reflow while dragging. Freeze the screen-to-role
  // transform at pointer-down so a canvas resize adds no pointer motion.
  let dragFromClient: ((client: StagePointerPosition) => StagePointerPosition) | null = null;
  const movePosition = (event: FederatedPointerEvent): StagePointerPosition => {
    const scene = refs.sceneRef.current;
    const drag = refs.dragRef.current;
    if (!drag || !scene) return pointerPosition(event);
    if (dragFromClient && event.client && drag.visual.kind !== 'reference-image') {
      return dragFromClient(event.client);
    }
    return scene.disguiseRoot.toLocal(event.global);
  };
  let pendingDragCursor: CollabCursorPoint | null | undefined;
  let pendingMove: StagePointerPosition | null = null;
  let moveRafId = 0;
  let pendingHover: StagePointerPosition | null = null;
  let hoverRafId = 0;
  let pendingSelectRafId = 0;
  let pendingSelectQueue: Array<{ id: string; additive: boolean }> = [];
  let selectionBeforeQueue: string[] | null = null;
  let marquee: MarqueeSelectionState | null = null;

  const pointerMovedFromDown = (event: FederatedPointerEvent): boolean => {
    if (!pointerDown) return false;
    const dx = event.global.x - pointerDown.x;
    const dy = event.global.y - pointerDown.y;
    return dx * dx + dy * dy > CLICK_MOVE_TOLERANCE_SQUARED;
  };

  const hasActivePointerOperation = (): boolean => Boolean(
    refs.brushDrawRef.current || refs.pinOutlineDragRef?.current || refs.dragRef.current || marquee
  );

  const cancelScheduledHover = () => {
    if (hoverRafId) cancelAnimationFrame(hoverRafId);
    hoverRafId = 0;
    pendingHover = null;
  };

  const clearHover = () => {
    cancelScheduledHover();
    if (clearStageDecorationHover(refs.sceneRef.current, refs.canvasViewRef?.current)) {
      onRenderRequest?.();
    }
  };

  const applyHoverMove = (position: StagePointerPosition): void => {
    if (hasActivePointerOperation()) return;
    const scene = refs.sceneRef.current;
    if (!scene || !scene.decorationInteractionEnabled) return;
    if (refs.stageDecoClickSelectRef?.current === false) {
      clearHover();
      return;
    }

    const hitId = hitTestStageDecoration(
      scene,
      refs.roleRef.current,
      position,
      refs.selectedIdsRef.current,
      refs.lockedLayerIdsRef?.current
    );
    const canvas = refs.canvasViewRef?.current;
    if (canvas) {
      canvas.style.cursor = hitId ? 'pointer' : '';
    }

    const hoverDeco = hitId && !getSelectedIdsSet(refs.selectedIdsRef.current).has(hitId)
      ? (scene.decorationsById?.get(hitId) ??
        refs.roleRef.current.decorations.find((deco) => deco.id === hitId) ??
        null)
      : null;
    const nextHoverId = hoverDeco?.id ?? null;
    if (nextHoverId !== (scene.hoverHighlightDecoId ?? null)) {
      const point = hoverDeco && scene.remoteDragPositions?.get(hoverDeco.id);
      syncHoverHighlight(scene, hoverDeco && point ? { ...hoverDeco, ...point, ...scene.remoteTransformPositions?.get(hoverDeco.id) } : hoverDeco);
      onRenderRequest?.();
    }
  };

  const scheduleHoverUpdate = (event: FederatedPointerEvent): void => {
    pendingHover = pointerPosition(event);
    if (!hoverRafId) {
      hoverRafId = requestAnimationFrame(() => {
        hoverRafId = 0;
        const position = pendingHover;
        pendingHover = null;
        if (position) applyHoverMove(position);
      });
    }
  };

  const applyPointerMove = (position: StagePointerPosition, cursor?: CollabCursorPoint | null): boolean => {
    if (marquee) {
      const updated = updateMarqueeSelection(marquee, position, refs, CLICK_MOVE_TOLERANCE_SQUARED);
      if (updated) onRenderRequest?.();
      return updated;
    }
    if (refs.pinOutlineDragRef?.current) {
      const updated = updatePinOutlinePointerMove(position, refs);
      if (updated) onRenderRequest?.();
      return updated;
    }
    const updated = refs.brushDrawRef.current
      ? appendBrushFillPoint(position, refs)
      : cursor === undefined ? updateDecorationDrag(position, refs) : updateDecorationDrag(position, refs, cursor);
    if (updated) onRenderRequest?.();
    return updated;
  };

  const cancelScheduledMove = () => {
    if (moveRafId) cancelAnimationFrame(moveRafId);
    moveRafId = 0;
    pendingMove = null;
    pendingDragCursor = undefined;
  };

  const flushScheduledMove = (latestPosition?: StagePointerPosition): boolean => {
    if (latestPosition) pendingMove = latestPosition;
    if (moveRafId) cancelAnimationFrame(moveRafId);
    moveRafId = 0;

    const position = pendingMove;
    pendingMove = null;
    pendingDragCursor = undefined;
    return position ? applyPointerMove(position) : false;
  };

  const schedulePointerMove = (event: FederatedPointerEvent, cursor?: CollabCursorPoint): boolean => {
    if (!hasActivePointerOperation()) return false;
    pendingMove = movePosition(event);
    pendingDragCursor = cursor;
    if (!moveRafId) {
      moveRafId = requestAnimationFrame(() => {
        moveRafId = 0;
        const position = pendingMove;
        pendingMove = null;
        const latestCursor = pendingDragCursor;
        pendingDragCursor = undefined;
        if (position) applyPointerMove(position, latestCursor);
      });
    }
    return true;
  };

  const cancelScheduledSelect = () => {
    if (pendingSelectRafId) cancelAnimationFrame(pendingSelectRafId);
    pendingSelectRafId = 0;
    pendingSelectQueue = [];
    if (selectionBeforeQueue !== null) {
      refs.selectedIdsRef.current = selectionBeforeQueue;
      selectionBeforeQueue = null;
    }
  };

  const scheduleSelectDecoration = (id: string, additive: boolean, previousSelection: string[]) => {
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

  // The active drag owns its initiating pointer until release or cancel.
  const isOtherDragPointer = (event: FederatedPointerEvent): boolean =>
    Boolean(refs.dragRef.current && pointerDown && pointerDown.pointerId !== event.pointerId);

  const handlePointerDown = (event: FederatedPointerEvent) => {
    if (isOtherDragPointer(event)) return;
    clearHover();
    dragFromClient = null;
    const scene = refs.sceneRef.current;

    if (refs.pinOutlineRef && refs.pinOutlineRef.current.mode !== 'off') {
      pointerDown = {
        x: event.global.x,
        y: event.global.y,
        pointerId: event.pointerId,
        emptyStageTarget: false
      };
      beginPinOutlinePointerDown(event, pointerPosition(event), refs);
      onRenderRequest?.();
      return;
    }

    // Only primary mouse button (or touch/synthetic tests with undefined button) starts brush/drag/marquee.
    if (event.button !== undefined && event.button !== 0) return;

    const isPassThroughTarget =
      event.target === event.currentTarget ||
      isUnselectedReferenceImageTarget(scene, refs.selectedReferenceImageIdRef.current, event.target);
    pointerDown = {
      x: event.global.x,
      y: event.global.y,
      pointerId: event.pointerId,
      emptyStageTarget: isPassThroughTarget
    };

    if (refs.brushFillRef.current.active) {
      beginBrushFillDraw(pointerPosition(event), refs);
      onRenderRequest?.();
      return;
    }

    if (!scene || !scene.decorationInteractionEnabled) return;

    const additive = Boolean(event.shiftKey || event.ctrlKey || event.metaKey);
    if (refs.dragRef.current || !isPassThroughTarget) return;

    const local = scene.disguiseRoot.toLocal(event.global);
    const hitId = hitTestStageDecoration(
      scene,
      refs.roleRef.current,
      pointerPosition(event),
      refs.selectedIdsRef.current,
      refs.lockedLayerIdsRef?.current
    );
    const clickSelectDisabled = refs.stageDecoClickSelectRef?.current === false;
    if (!hitId) {
      if (clickSelectDisabled) {
        pointerDown.emptyStageTarget = false;
        return;
      }
      cancelScheduledSelect();
      marquee = beginMarqueeSelection(local.x, local.y, additive);
      return;
    }
    if (clickSelectDisabled && (additive || !refs.selectedIdsRef.current.includes(hitId))) {
      // Click-to-select disabled: an unselected deco cannot be picked on stage. Keep the current selection.
      // Already-selected decos still fall through below so they can be dragged.
      pointerDown.emptyStageTarget = false;
      return;
    }

    if (event.client) {
      const dx = event.global.x - event.client.x;
      const dy = event.global.y - event.client.y;
      const matrix = scene.disguiseRoot.worldTransform.clone();
      dragFromClient = client => matrix.applyInverse({ x: client.x + dx, y: client.y + dy });
    }
    pointerDown.emptyStageTarget = false;
    const currentSelected = refs.selectedIdsRef.current;
    const lockedIds = refs.lockedLayerIdsRef?.current;
    const unlockedForDrag = (ids: readonly string[]) =>
      lockedIds?.size ? ids.filter((id) => !lockedIds.has(id)) : [...ids];

    if (additive) {
      const nextSelected = currentSelected.includes(hitId)
        ? currentSelected.filter((id) => id !== hitId)
        : [...currentSelected, hitId];
      refs.selectedIdsRef.current = nextSelected;
      scheduleSelectDecoration(hitId, true, currentSelected);
      if (nextSelected.includes(hitId)) {
        const dragIds = unlockedForDrag(nextSelected);
        if (dragIds.length) {
          beginDecorationDrag(hitId, pointerPosition(event), scene.disguiseRoot, refs, dragIds);
        }
      }
      return;
    }

    if (currentSelected.includes(hitId)) {
      if (lockedIds?.size) {
        const dragIds = unlockedForDrag(currentSelected);
        if (dragIds.length) {
          beginDecorationDrag(hitId, pointerPosition(event), scene.disguiseRoot, refs, dragIds);
        }
      } else {
        beginDecorationDrag(hitId, pointerPosition(event), scene.disguiseRoot, refs);
      }
      return;
    }

    refs.selectedIdsRef.current = [hitId];
    beginDecorationDrag(hitId, pointerPosition(event), scene.disguiseRoot, refs, [hitId]);
    scheduleSelectDecoration(hitId, false, currentSelected);
  };

  const hasCombinedDragPresence = () => {
    const drag = refs.dragRef.current;
    return combineDragPresence && Boolean(refs.callbacksRef.current.onCollabDragPreview)
      && !!drag && drag.visual.kind !== 'reference-image';
  };

  const handleMove = (event: FederatedPointerEvent) => {
    if (isOtherDragPointer(event)) return;
    const combined = hasCombinedDragPresence();
    let cursor: CollabCursorPoint | undefined;
    const onCollabCursorMove = refs.callbacksRef.current.onCollabCursorMove;
    if (onCollabCursorMove && refs.sceneRef.current) {
      const local = refs.sceneRef.current.disguiseRoot.toLocal(event.global);
      if (Number.isFinite(local.x) && Number.isFinite(local.y)) {
        const point = { x: Math.round(local.x * 10) / 10, y: Math.round(local.y * 10) / 10 };
        if (combined) cursor = point;
        else onCollabCursorMove(point);
      }
    }

    if (pointerDown && pointerMovedFromDown(event)) {
      pointerDown.emptyStageTarget = false;
    }

    if (schedulePointerMove(event, cursor)) {
      if (pointerDown) pointerDown.emptyStageTarget = false;
    } else if (!hasActivePointerOperation()) {
      if (refs.pinOutlineRef && refs.pinOutlineRef.current.mode !== 'off') {
        if (updatePinOutlineHover(pointerPosition(event), refs)) {
          onRenderRequest?.();
        }
      } else if (refs.sceneRef.current?.decorationInteractionEnabled) {
        scheduleHoverUpdate(event);
      }
    }
  };

  const finishPointerOperation = (event: FederatedPointerEvent): boolean => {
    if (hasActivePointerOperation()) {
      flushScheduledMove(movePosition(event));
    }
    dragFromClient = null;
    const activeMarquee = marquee;
    marquee = null;
    if (commitMarqueeSelection(activeMarquee, refs)) {
      cancelScheduledSelect();
      onRenderRequest?.();
      return true;
    }
    if (commitBrushFillDraw(refs)) {
      onRenderRequest?.();
      return true;
    }
    if (commitPinOutlinePointerUp(refs)) {
      onRenderRequest?.();
      return true;
    }
    if (commitDecorationDrag(refs, false, onRenderRequest)) {
      onRenderRequest?.();
      return true;
    }
    return false;
  };

  const handleUp = (event: FederatedPointerEvent) => {
    if (isOtherDragPointer(event)) return;
    const isEmptyUpTarget =
      event.target === event.currentTarget ||
      isUnselectedReferenceImageTarget(
        refs.sceneRef.current,
        refs.selectedReferenceImageIdRef.current,
        event.target
      );
    const shouldClearSelection = Boolean(pointerDown?.emptyStageTarget && isEmptyUpTarget);
    pointerDown = null;

    if (finishPointerOperation(event)) return;

    if (shouldClearSelection) {
      cancelScheduledSelect();
      refs.selectedIdsRef.current = [];
      refs.callbacksRef.current.onClearSelection();
    }
  };

  const handleUpOutside = (event: FederatedPointerEvent) => {
    if (isOtherDragPointer(event)) return;
    pointerDown = null;
    finishPointerOperation(event);
  };

  const cancelDecorationDrag = (): boolean => {
    const drag = refs.dragRef.current;
    if (!drag) return false;
    pointerDown = null;
    dragFromClient = null;
    cancelScheduledMove();
    commitDecorationDrag(refs, true);
    onRenderRequest?.();
    return true;
  };

  const cancelMarqueeSelection = (): boolean => {
    if (!marquee) return false;
    marquee = null;
    pointerDown = null;
    cancelScheduledMove();
    drawMarqueeSelectionBox(refs, null);
    onRenderRequest?.();
    return true;
  };

  const handleCancel = (event: FederatedPointerEvent) => {
    if (isOtherDragPointer(event)) return;
    if (cancelDecorationDrag()) return;
    if (cancelMarqueeSelection()) return;
    handleUpOutside(event);
  };

  // Pixi's EventSystem does not map the native pointercancel event.
  // Only abort our own decoration gesture; unrelated pointers and other
  // editing tools must not be affected by this additional DOM listener.
  const handleNativeCancel = (event: PointerEvent) => {
    if (pointerDown?.pointerId !== event.pointerId) return;
    if (!cancelDecorationDrag()) cancelMarqueeSelection();
  };

  const handlePointerLeave = () => {
    clearHover();
    pendingDragCursor = undefined;
    refs.callbacksRef.current.onCollabCursorMove?.(null);
  };

  const dispose = () => {
    refs.callbacksRef.current.onCollabDragPreview?.(null);
    pointerDown = null;
    marquee = null;
    drawMarqueeSelectionBox(refs, null);
    clearHover();
    cancelScheduledSelect();
    cancelScheduledMove();
  };

  return {
    handlePointerDown,
    handleMove,
    handleUp,
    handleUpOutside,
    handleCancel,
    handleNativeCancel,
    handlePointerLeave,
    dispose
  };
}
