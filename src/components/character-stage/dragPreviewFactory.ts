import type { Container } from 'pixi.js';
import { summarizeMultiDragPositions } from '../../lib/stage/characterStageHelpers';
import type { DecorationLayer } from '../../types/role';
import { getDisplayRootPosition } from './sceneGeometry';
import { setDecorationInteractionEnabled } from './sceneSync';
import { createLargeMultiDragPreview } from './stageOverlayVisuals';
import type { DraggedDisplayItem, DragState, StagePointerPosition, StageRuntimeRefs, StageSceneState } from './types';

export function selectedDecorationsForDrag(decorations: DecorationLayer[], selectedIds: readonly string[]): DecorationLayer[] {
  const selectedSet = new Set(selectedIds);
  return decorations.filter(deco => selectedSet.has(deco.id));
}

export function createDragState(
  scene: StageSceneState,
  root: Container,
  global: StagePointerPosition,
  startX: number,
  startY: number,
  selectionIds: string[],
  visual: DragState['visual']
): DragState {
  const local = root.toLocal(global);
  return {
    selectionIds,
    offsetX: local.x - startX,
    offsetY: local.y - startY,
    controllerStartX: scene.selectionDragController.position.x,
    controllerStartY: scene.selectionDragController.position.y,
    visual
  };
}

export function beginDirectDrag(id: string, global: StagePointerPosition, root: Container, selectionIds: string[], refs: StageRuntimeRefs): boolean {
  const scene = refs.sceneRef.current;
  const record = scene?.decoDisplays.get(id);
  if (!scene || !record) return false;

  const start = getDisplayRootPosition(record.container, scene.disguiseRoot);
  refs.dragRef.current = createDragState(scene, root, global, start.x, start.y, selectionIds, {
    kind: 'direct',
    container: record.container,
    startX: start.x,
    startY: start.y,
    currentX: start.x,
    currentY: start.y
  });
  return true;
}

export function beginReferenceImageDrag(id: string, global: StagePointerPosition, root: Container, refs: StageRuntimeRefs): void {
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
  refs.dragRef.current = createDragState(scene, root, global, start.x, start.y, [], {
    kind: 'reference-image',
    id,
    container: record.container,
    startX: start.x,
    startY: start.y,
    currentX: start.x,
    currentY: start.y
  });
}

export function summarizePreviewDrag(
  scene: StageSceneState,
  selected: readonly DecorationLayer[]
): NonNullable<ReturnType<typeof summarizeMultiDragPositions>> | null {
  const points = selected.map(deco => {
    const record = scene.decoDisplays.get(deco.id);
    const position = record ? getDisplayRootPosition(record.container, scene.disguiseRoot) : deco;
    return { id: deco.id, x: position.x, y: position.y };
  });
  return summarizeMultiDragPositions(points);
}

export function beginPreviewDrag(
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

  refs.dragRef.current = createDragState(scene, root, global, summary.centerX, summary.centerY, selectionIds, {
    kind: 'preview',
    container: preview,
    startX: summary.centerX,
    startY: summary.centerY,
    currentX: summary.centerX,
    currentY: summary.centerY
  });
}

export function beginMultiDrag(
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

  refs.dragRef.current = createDragState(scene, root, global, summary.centerX, summary.centerY, selectionIds, {
    kind: 'multi',
    items,
    startX: summary.centerX,
    startY: summary.centerY,
    currentX: summary.centerX,
    currentY: summary.centerY
  });
  return true;
}
