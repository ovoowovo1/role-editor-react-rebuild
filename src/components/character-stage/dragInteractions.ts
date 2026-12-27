import type { CollabCursorPoint } from '../../types/collab';
import { releaseDragBatch } from './dragBatch';
import { alignPeerGlows } from './peerSelectionGlow';
import { Container } from 'pixi.js';
import { applyPreviewDimensions, positionPreview } from './remoteDrag';
import type { DecorationLayer } from '../../types/role';
import {
  dragAnchorPosition,
  multiDragStartMode,
  positionRange,
  summarizeMultiDragPositions
} from '../../lib/stage/characterStageHelpers';
import { createLargeMultiDragPreview } from './stageOverlayVisuals';
import { getDisplayRootPosition } from './sceneGeometry';
import {
  isDecorationDisplaySyncCurrent,
  setDecorationInteractionEnabled,
  syncDisguiseChildOrder,
  syncSelectionControllerForIds
} from './sceneSync';
import type { DraggedDisplayItem, StagePointerPosition, StageRuntimeRefs, StageSceneState } from './types';

let dragSequence = 0;

function selectedDecorationsForDrag(
  decorations: DecorationLayer[],
  selectedIds: readonly string[]
): DecorationLayer[] {
  const selectedSet = new Set(selectedIds);
  return decorations.filter((deco) => selectedSet.has(deco.id));
}

function beginDirectDrag(
  id: string,
  global: StagePointerPosition,
  root: Container,
  selectionIds: string[],
  refs: StageRuntimeRefs
): boolean {
  const scene = refs.sceneRef.current;
  const record = scene?.decoDisplays.get(id);
  if (!scene || !record) return false;

  const start = getDisplayRootPosition(record.container, scene.disguiseRoot);
  const local = root.toLocal(global);
  refs.dragRef.current = {
    selectionIds,
    offsetX: local.x - start.x,
    offsetY: local.y - start.y,
    controllerStartX: scene.selectionDragController.position.x,
    controllerStartY: scene.selectionDragController.position.y,
    visual: {
      kind: 'direct',
      container: record.container,
      startX: start.x,
      startY: start.y,
      currentX: start.x,
      currentY: start.y
    }
  };
  return true;
}

export function beginReferenceImageDrag(
  id: string,
  global: StagePointerPosition,
  root: Container,
  refs: StageRuntimeRefs
): void {
  if (refs.brushFillRef.current.active || refs.dragRef.current) return;
  if (refs.selectedReferenceImageIdRef.current !== id) return;
  if (refs.lockedReferenceImageIdsRef?.current.has(id)) return;
  const scene = refs.sceneRef.current;
  const record = scene?.referenceImageDisplays.get(id);
  if (!scene || !record) return;

  scene.selectionDragController.eventMode = 'none';
  scene.selectionDragController.cursor = 'default';
  setDecorationInteractionEnabled(scene, false);
  const start = getDisplayRootPosition(record.container, scene.disguiseRoot);
  const local = root.toLocal(global);
  refs.dragRef.current = {
    selectionIds: [],
    offsetX: local.x - start.x,
    offsetY: local.y - start.y,
    controllerStartX: scene.selectionDragController.position.x,
    controllerStartY: scene.selectionDragController.position.y,
    visual: {
      kind: 'reference-image',
      id,
      container: record.container,
      startX: start.x,
      startY: start.y,
      currentX: start.x,
      currentY: start.y
    }
  };
}

function summarizePreviewDrag(
  scene: StageSceneState,
  selected: readonly DecorationLayer[]
): NonNullable<ReturnType<typeof summarizeMultiDragPositions>> {
  let totalX = 0;
  let totalY = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const deco of selected) {
    const record = scene.decoDisplays.get(deco.id);
    const position = record ? getDisplayRootPosition(record.container, scene.disguiseRoot) : deco;
    totalX += position.x;
    totalY += position.y;
    minX = Math.min(minX, position.x);
    minY = Math.min(minY, position.y);
    maxX = Math.max(maxX, position.x);
    maxY = Math.max(maxY, position.y);
  }
  return {
    count: selected.length,
    centerX: totalX / selected.length,
    centerY: totalY / selected.length,
    minX, minY, maxX, maxY
  };
}

function beginPreviewDrag(
  global: StagePointerPosition,
  root: Container,
  selectionIds: string[],
  summary: NonNullable<ReturnType<typeof summarizeMultiDragPositions>>,
  refs: StageRuntimeRefs
): void {
  const scene = refs.sceneRef.current;
  if (!scene) return;

  const preview = createLargeMultiDragPreview(summary.maxX - summary.minX, summary.maxY - summary.minY);
  preview.position.set(summary.centerX, summary.centerY);
  scene.dragPreviewContainer = preview;
  scene.disguiseRoot.addChild(preview);

  const local = root.toLocal(global);
  refs.dragRef.current = {
    selectionIds,
    offsetX: local.x - summary.centerX,
    offsetY: local.y - summary.centerY,
    controllerStartX: scene.selectionDragController.position.x,
    controllerStartY: scene.selectionDragController.position.y,
    visual: {
      kind: 'preview',
      container: preview,
      startX: summary.centerX,
      startY: summary.centerY,
      currentX: summary.centerX,
      currentY: summary.centerY
    }
  };
}

function beginMultiDrag(
  global: StagePointerPosition,
  root: Container,
  selectionIds: string[],
  selectedDecorations: DecorationLayer[],
  displayPositions: Map<string, StagePointerPosition>,
  summary: NonNullable<ReturnType<typeof summarizeMultiDragPositions>>,
  refs: StageRuntimeRefs
): boolean {
  const scene = refs.sceneRef.current;
  if (!scene) return false;

  const items: DraggedDisplayItem[] = [];
  for (const deco of selectedDecorations) {
    const record = scene.decoDisplays.get(deco.id);
    if (!record) continue;
    const start = displayPositions.get(deco.id) ?? getDisplayRootPosition(record.container, scene.disguiseRoot);
    items.push({
      id: deco.id,
      container: record.container,
      startX: start.x,
      startY: start.y
    });
  }
  if (items.length < 2) return false;

  const local = root.toLocal(global);
  refs.dragRef.current = {
    selectionIds,
    offsetX: local.x - summary.centerX,
    offsetY: local.y - summary.centerY,
    controllerStartX: scene.selectionDragController.position.x,
    controllerStartY: scene.selectionDragController.position.y,
    visual: {
      kind: 'multi',
      items,
      startX: summary.centerX,
      startY: summary.centerY,
      currentX: summary.centerX,
      currentY: summary.centerY
    }
  };
  return true;
}

export function beginDecorationDrag(
  id: string,
  global: StagePointerPosition,
  root: Container,
  refs: StageRuntimeRefs,
  overrideSelectedIds?: readonly string[]
): void {
  if (refs.brushFillRef.current.active || refs.dragRef.current) return;

  const scene = refs.sceneRef.current;
  if (!scene) return;

  const role = refs.roleRef.current;
  const selectedIds = overrideSelectedIds ?? refs.selectedIdsRef.current;
  if (selectedIds.length === 1 && selectedIds[0] !== id) return;
  // A single selected ID can't be affected by the document's layer order.
  // While display synchronization is deferred, read the live document instead.
  const indexedSelection = selectedIds.length === 1 && isDecorationDisplaySyncCurrent(scene, role);
  const selectedLayer = indexedSelection ? scene.decorationsById.get(id) : undefined;
  const selectedDecorations = indexedSelection
    ? selectedLayer ? [selectedLayer] : []
    : selectedDecorationsForDrag(role.decorations, selectedIds);
  const selectionIds = selectedDecorations.map((deco) => deco.id);
  if (!selectionIds.includes(id)) return;

  releaseDragBatch(scene);
  // A local drag always starts at the committed position, even during a peer preview.
  for (const layer of selectedDecorations) {
    if (scene.remoteDragPositions?.delete(layer.id)) {
      positionPreview(scene, layer.id, layer.x, layer.y);
      if (scene.remoteTransformPositions?.delete(layer.id)) applyPreviewDimensions(scene, layer.id, layer);
      scene.decorationHitIndex = null;
    }
  }

  const restoreInteractionIfAborted = () => {
    if (refs.dragRef.current) return;
    const pinActive = (refs.pinOutlineRef?.current.mode ?? 'off') !== 'off';
    setDecorationInteractionEnabled(
      scene,
      !refs.brushFillRef.current.active && !pinActive,
      refs.lockedReferenceImageIdsRef?.current
    );
    syncSelectionControllerForIds(
      scene,
      refs.selectedIdsRef.current,
      false,
      refs.headGlowAlwaysOnRef?.current ?? false
    );
  };

  scene.selectionDragController.eventMode = 'none';
  scene.selectionDragController.cursor = 'default';
  setDecorationInteractionEnabled(scene, false);
  syncDisguiseChildOrder(scene, refs.roleRef.current, refs.layerOrderRef?.current);

  if (selectedDecorations.length < 2) {
    if (!beginDirectDrag(id, global, root, selectionIds, refs)) {
      restoreInteractionIfAborted();
    }
    return;
  }

  // A preview never translates individual Pixi children during the drag, so
  // reduce its bounds immediately instead of keeping a Map and an Array of all
  // selected positions alive until the pointer-down handler finishes.
  if (multiDragStartMode(selectedDecorations.length, 0) === 'preview') {
    beginPreviewDrag(global, root, selectionIds, summarizePreviewDrag(scene, selectedDecorations), refs);
    restoreInteractionIfAborted();
    return;
  }

  const displayPositions = new Map<string, StagePointerPosition>();
  const positions: Array<{ id: string; x: number; y: number }> = [];
  let displayCount = 0;

  for (const deco of selectedDecorations) {
    const record = scene.decoDisplays.get(deco.id);
    if (record) displayCount += 1;
    const position = record
      ? getDisplayRootPosition(record.container, scene.disguiseRoot)
      : { x: deco.x, y: deco.y };
    displayPositions.set(deco.id, position);
    positions.push({ id: deco.id, ...position });
  }

  const summary = summarizeMultiDragPositions(positions);
  if (!summary) {
    restoreInteractionIfAborted();
    return;
  }

  const mode = multiDragStartMode(selectedDecorations.length, displayCount);
  if (
    mode === 'multi' &&
    beginMultiDrag(global, root, selectionIds, selectedDecorations, displayPositions, summary, refs)
  ) {
    return;
  }

  if (!beginDirectDrag(id, global, root, selectionIds, refs)) {
    restoreInteractionIfAborted();
  }
}

export function updateDecorationDrag(
  local: StagePointerPosition,
  refs: StageRuntimeRefs,
  cursor?: CollabCursorPoint | null
): boolean {
  const drag = refs.dragRef.current;
  const scene = refs.sceneRef.current;
  if (!drag || !scene) return false;

  const next = dragAnchorPosition(
    local.x,
    local.y,
    drag.offsetX,
    drag.offsetY,
    positionRange(refs.roleRef.current)
  );
  if (drag.visual.kind === 'multi') {
    drag.visual.currentX = next.x;
    drag.visual.currentY = next.y;
    const dx = next.x - drag.visual.startX;
    const dy = next.y - drag.visual.startY;
    for (const item of drag.visual.items) {
      if (!item.container.destroyed) {
        item.container.position.set(item.startX + dx, item.startY + dy);
      }
    }
  } else {
    drag.visual.currentX = next.x;
    drag.visual.currentY = next.y;
    if (!drag.visual.container.destroyed) {
      drag.visual.container.position.set(next.x, next.y);
    }
  }
  if (drag.selectionIds.length) {
    alignPeerGlows(scene, drag.selectionIds);
  }
  const publish = refs.callbacksRef.current.onCollabDragPreview;
  if (publish && drag.visual.kind !== 'reference-image') {
    if (!drag.preview) {
      const items = (isDecorationDisplaySyncCurrent(scene, refs.roleRef.current)
        ? drag.selectionIds.flatMap(id => scene.decorationsById.get(id) ?? [])
        : selectedDecorationsForDrag(refs.roleRef.current.decorations, drag.selectionIds))
        .map(({ id, x, y }) => ({ id, x, y }));
      drag.preview = { dragId: String(++dragSequence), items, dx: 0, dy: 0 };
    }
    const preview = { ...drag.preview, dx: next.x - drag.visual.startX, dy: next.y - drag.visual.startY };
    if (cursor === undefined) publish(preview);
    else publish(preview, cursor);
  }
  if (drag.visual.kind !== 'reference-image' && !scene.selectionDragController.destroyed) {
    scene.selectionDragController.position.set(
      drag.controllerStartX + next.x - drag.visual.startX,
      drag.controllerStartY + next.y - drag.visual.startY
    );
  }
  return true;
}

export function commitDecorationDrag(
  refs: StageRuntimeRefs,
  cancelled = false,
  onRenderRequest?: () => void
): boolean {
  const drag = refs.dragRef.current;
  if (!drag) return false;

  refs.dragRef.current = null;
  const scene = refs.sceneRef.current;
  const { visual } = drag;
  const currentX = visual.kind === 'multi'
    ? visual.currentX
    : visual.currentX ?? (visual.container.destroyed ? visual.startX : visual.container.position.x);
  const currentY = visual.kind === 'multi'
    ? visual.currentY
    : visual.currentY ?? (visual.container.destroyed ? visual.startY : visual.container.position.y);
  const dx = currentX - visual.startX;
  const dy = currentY - visual.startY;

  if (visual.kind === 'preview') {
    if (scene?.dragPreviewContainer === visual.container) {
      scene.dragPreviewContainer = null;
    }
    if (!visual.container.destroyed) {
      visual.container.destroy({ children: true });
    }
  }

  if (scene && cancelled) {
    scene.selectionDragController.position.set(drag.controllerStartX, drag.controllerStartY);
    if (visual.kind === 'reference-image') {
      if (!visual.container.destroyed) {
        visual.container.position.set(visual.startX, visual.startY);
      }
    } else {
      for (const layer of selectedDecorationsForDrag(refs.roleRef.current.decorations, drag.selectionIds)) {
        positionPreview(scene, layer.id, layer.x, layer.y);
      }
      scene.decorationHitIndex = null;
    }
  } else if (scene && !cancelled && (dx !== 0 || dy !== 0)) {
    if (visual.kind === 'reference-image') {
      const refRecord = scene.referenceImageDisplays?.get(visual.id);
      if (refRecord) refRecord.appliedImage = undefined;
    } else if (visual.kind === 'direct' || visual.kind === 'multi') {
      const keepHitIndex = Boolean(scene.decorationHitIndex && drag.selectionIds.length <= 16);
      for (const id of drag.selectionIds) {
        const record = scene.decoDisplays?.get(id);
        if (!record) continue;
        record.transformKey = '';
        if (!keepHitIndex) {
          record.appliedDecoration = undefined;
        }
      }
      if (!keepHitIndex) {
        scene.decorationHitIndex = null;
      }
    }
  }

  if (scene) {
    alignPeerGlows(scene, drag.selectionIds);
    const pinActive = (refs.pinOutlineRef?.current.mode ?? 'off') !== 'off';
    setDecorationInteractionEnabled(
      scene,
      !refs.brushFillRef.current.active && !pinActive,
      refs.lockedReferenceImageIdsRef?.current
    );
    syncDisguiseChildOrder(scene, refs.roleRef.current, refs.layerOrderRef?.current);
    if (
      visual.kind !== 'reference-image' &&
      (cancelled || (dx === 0 && dy === 0) || !scene.selectionDragController.visible)
    ) {
      syncSelectionControllerForIds(
        scene,
        refs.selectedIdsRef.current,
        false,
        refs.headGlowAlwaysOnRef?.current ?? false
      );
    }
  }

  if (visual.kind === 'reference-image') {
    const refImagesBeforeCommit = refs.referenceImagesRef?.current;
    if (!cancelled) {
      refs.callbacksRef.current.onCommitReferenceImageDrag?.(visual.id, dx, dy);
    }
    if (
      scene &&
      !cancelled &&
      (dx !== 0 || dy !== 0) &&
      refImagesBeforeCommit &&
      typeof requestAnimationFrame === 'function'
    ) {
      requestAnimationFrame(() => {
        if (
          refs.dragRef.current ||
          refs.sceneRef.current !== scene ||
          refs.referenceImagesRef?.current !== refImagesBeforeCommit
        ) {
          return;
        }
        const refRecord = scene.referenceImageDisplays?.get(visual.id);
        if (refRecord && !refRecord.container.destroyed) {
          refRecord.container.position.set(visual.startX, visual.startY);
          onRenderRequest?.();
        }
      });
    }
  } else {
    const roleBeforeCommit = refs.roleRef.current;
    try {
      if (!cancelled) refs.callbacksRef.current.onCommitDrag(drag.selectionIds, dx, dy);
    } finally {
      refs.callbacksRef.current.onCollabDragPreview?.(null);
    }
    if (
      scene &&
      !cancelled &&
      (dx !== 0 || dy !== 0) &&
      (visual.kind === 'direct' || visual.kind === 'multi' || visual.kind === 'preview') &&
      typeof requestAnimationFrame === 'function'
    ) {
      requestAnimationFrame(() => {
        if (
          refs.dragRef.current ||
          refs.sceneRef.current !== scene ||
          refs.roleRef.current !== roleBeforeCommit
        ) {
          return;
        }
        if (visual.kind !== 'preview') {
          for (const layer of selectedDecorationsForDrag(roleBeforeCommit.decorations, drag.selectionIds)) {
            positionPreview(scene, layer.id, layer.x, layer.y);
          }
          scene.decorationHitIndex = null;
        }
        syncSelectionControllerForIds(
          scene,
          refs.selectedIdsRef.current,
          false,
          refs.headGlowAlwaysOnRef?.current ?? false
        );
        onRenderRequest?.();
      });
    }
  }
  return true;
}
