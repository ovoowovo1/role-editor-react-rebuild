import type { Container } from 'pixi.js';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer } from '../../types/role';
import { clamp } from '../../lib/math';
import {
  decorationDisplayKey,
  selectionControllerPosition,
  selectionDragVisualKey,
  shouldUsePointBoundsForSelection
} from '../../lib/stage/characterStageHelpers';
import { applyDecorationDisplayTransform, createDecorationVisual } from './pixiVisuals';
import { getCachedControllerGlowFilter, getCachedHoverGlowFilter } from './stageOverlayVisuals';
import type { StageSceneState } from './types';

interface StableSelectionOverlay {
  selected: readonly DecorationLayer[];
  controller: Container;
  targetId: string;
  centerX: number;
  centerY: number;
}

const stableSelectionOverlays = new WeakMap<StageSceneState, StableSelectionOverlay>();

function sameOrderedSelection(
  previous: readonly DecorationLayer[],
  current: readonly DecorationLayer[]
): boolean {
  if (previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) {
    if (previous[i] !== current[i]) return false;
  }
  return true;
}

export function hideSelectionDragController(scene: StageSceneState): void {
  stableSelectionOverlays.delete(scene);
  scene.selectionDragTargetId = null;
  scene.selectionDragVisualKey = '';
  scene.selectionDragVisualsById.clear();
  scene.selectionDragVisualDisplayKeysById.clear();
  scene.selectionDragController.visible = false;
  scene.selectionDragController.eventMode = 'none';
  scene.selectionDragController.cursor = 'default';
  scene.selectionDragController.hitArea = null;
  scene.selectionDragController.filters = null;
  scene.selectionDragControllerGraphic.clear();
  scene.selectionDragControllerVisuals.removeChildren().forEach((child) => {
    if (!child.destroyed) child.destroy({ children: true });
  });
}

function replaceControllerVisualOrder(root: Container, visuals: Container[]): void {
  const current = root.children;
  if (
    current.length === visuals.length &&
    current.every((child, index) => child === visuals[index])
  ) {
    return;
  }

  root.removeChildren();
  const chunkSize = 1000;
  for (let index = 0; index < visuals.length; index += chunkSize) {
    root.addChild(...visuals.slice(index, index + chunkSize));
  }
}

function sameControllerVisualMembers(
  scene: StageSceneState,
  selectedDecorations: readonly DecorationLayer[]
): boolean {
  const children = scene.selectionDragControllerVisuals.children;
  if (
    scene.selectionDragVisualsById.size !== selectedDecorations.length ||
    children.length !== selectedDecorations.length
  ) {
    return false;
  }
  for (let i = 0; i < selectedDecorations.length; i += 1) {
    const deco = selectedDecorations[i];
    const visual = scene.selectionDragVisualsById.get(deco.id);
    if (!visual || children[i] !== visual) return false;
    if (scene.selectionDragVisualDisplayKeysById.get(deco.id) !== decorationDisplayKey(deco)) {
      return false;
    }
  }
  return true;
}

export function syncSelectionDragControllerVisuals(
  scene: StageSceneState,
  selectedDecorations: DecorationLayer[],
  centerX: number,
  centerY: number
): void {
  if (!sameControllerVisualMembers(scene, selectedDecorations)) {
    const nextDecorationsById = new Map(selectedDecorations.map((deco) => [deco.id, deco]));

    for (const [id, visual] of scene.selectionDragVisualsById) {
      const deco = nextDecorationsById.get(id);
      const displayKey = deco ? decorationDisplayKey(deco) : null;
      if (displayKey && scene.selectionDragVisualDisplayKeysById.get(id) === displayKey) continue;
      if (visual.parent === scene.selectionDragControllerVisuals) {
        scene.selectionDragControllerVisuals.removeChild(visual);
      }
      if (!visual.destroyed) visual.destroy({ children: true });
      scene.selectionDragVisualsById.delete(id);
      scene.selectionDragVisualDisplayKeysById.delete(id);
    }

    for (const deco of selectedDecorations) {
      if (scene.selectionDragVisualsById.has(deco.id)) continue;
      const visual = createDecorationVisual(deco, scene.failedTextures);
      if (!visual) continue;
      visual.eventMode = 'none';
      visual.cursor = 'default';
      scene.selectionDragVisualsById.set(deco.id, visual);
      scene.selectionDragVisualDisplayKeysById.set(deco.id, decorationDisplayKey(deco));
    }

    replaceControllerVisualOrder(
      scene.selectionDragControllerVisuals,
      selectedDecorations
        .map((deco) => scene.selectionDragVisualsById.get(deco.id))
        .filter((visual): visual is Container => Boolean(visual))
    );
    scene.selectionDragVisualKey = selectionDragVisualKey(selectedDecorations);
  }

  for (const deco of selectedDecorations) {
    const visual = scene.selectionDragVisualsById.get(deco.id);
    if (!visual) continue;
    visual.position.set(deco.x - centerX, deco.y - centerY);
    visual.rotation = (deco.rotation * Math.PI) / 180;
    visual.scale.set(deco.scaleX, deco.scaleY);
    visual.alpha = clamp(deco.opacity, 0, 1);
    visual.visible = deco.visible !== false;
  }
}

export function syncSelectionDragController(
  scene: StageSceneState,
  selectedDecorations: DecorationLayer[],
  hasActiveDrag: boolean
): void {
  if (hasActiveDrag) {
    hideSelectionDragController(scene);
    return;
  }

  const previous = stableSelectionOverlays.get(scene);
  const controller = scene.selectionDragController;
  if (
    previous &&
    previous.controller === controller &&
    controller.visible &&
    controller.eventMode === 'none' &&
    controller.hitArea === null &&
    scene.selectionDragTargetId === previous.targetId &&
    controller.position.x === previous.centerX &&
    controller.position.y === previous.centerY &&
    sameOrderedSelection(previous.selected, selectedDecorations)
  ) {
    return;
  }

  const visibleSelections = selectedDecorations.filter((deco) => deco.visible !== false);
  const target = visibleSelections[0];
  if (!target) {
    hideSelectionDragController(scene);
    return;
  }

  const center = selectionControllerPosition(visibleSelections);

  scene.selectionDragTargetId = target.id;
  controller.position.set(center.x, center.y);
  controller.visible = true;
  // Purely visual selection glow overlay: stage-level pixel hit-testing handles all clicks.
  controller.eventMode = 'none';
  controller.cursor = 'default';
  controller.hitArea = null;
  const glowFilter = getCachedControllerGlowFilter();
  if (controller.filters?.[0] !== glowFilter) {
    controller.filters = [glowFilter];
  }
  syncSelectionDragControllerVisuals(scene, visibleSelections, center.x, center.y);
  scene.selectionDragControllerGraphic.clear();

  if (shouldUsePointBoundsForSelection(visibleSelections.length)) {
    stableSelectionOverlays.set(scene, {
      selected: visibleSelections.length === selectedDecorations.length ? visibleSelections : selectedDecorations.slice(),
      controller,
      targetId: target.id,
      centerX: center.x,
      centerY: center.y
    });
  } else {
    stableSelectionOverlays.delete(scene);
  }
}

export function hideHoverHighlight(scene: StageSceneState): void {
  const overlay = scene.hoverHighlightOverlay;
  if (!overlay) {
    scene.hoverHighlightDecoId = null;
    return;
  }
  scene.hoverHighlightDecoId = null;
  scene.hoverHighlightDisplayKey = '';
  overlay.visible = false;
  overlay.eventMode = 'none';
  overlay.filters = null;
  if (scene.hoverHighlightVisual) {
    if (scene.hoverHighlightVisual.parent === overlay) {
      overlay.removeChild(scene.hoverHighlightVisual);
    }
    if (!scene.hoverHighlightVisual.destroyed) {
      scene.hoverHighlightVisual.destroy({ children: true });
    }
    scene.hoverHighlightVisual = null;
  }
}

// Share pointer-leave and keyboard-toggle cleanup without disturbing
// cursors owned by other tools when decoration interaction is disabled.
export function clearStageDecorationHover(
  scene: StageSceneState | null,
  canvas: HTMLCanvasElement | null | undefined
): boolean {
  const hadHighlight = Boolean(scene?.hoverHighlightDecoId);
  if (scene?.hoverHighlightDecoId) hideHoverHighlight(scene);
  if (canvas && scene?.decorationInteractionEnabled && canvas.style.cursor === 'pointer') {
    canvas.style.cursor = '';
  }
  return hadHighlight;
}

export function syncHoverHighlight(
  scene: StageSceneState,
  deco: DecorationLayer | null
): void {
  const overlay = scene.hoverHighlightOverlay;
  if (!overlay) return;
  if (!deco || deco.visible === false || deco.opacity <= 0) {
    hideHoverHighlight(scene);
    return;
  }

  const displayKey = decorationDisplayKey(deco);
  let visual = scene.hoverHighlightVisual ?? null;
  if (!visual || visual.destroyed || scene.hoverHighlightDisplayKey !== displayKey) {
    if (visual) {
      if (visual.parent === overlay) overlay.removeChild(visual);
      if (!visual.destroyed) visual.destroy({ children: true });
    }
    visual = createDecorationVisual(deco, scene.failedTextures);
    if (!visual) {
      hideHoverHighlight(scene);
      return;
    }
    visual.eventMode = 'none';
    visual.cursor = 'default';
    overlay.addChild(visual);
    scene.hoverHighlightVisual = visual;
    scene.hoverHighlightDisplayKey = displayKey;
  }

  applyDecorationDisplayTransform(visual, deco);
  overlay.eventMode = 'none';
  overlay.filters = [getCachedHoverGlowFilter()];
  overlay.visible = true;
  scene.hoverHighlightDecoId = deco.id;
}

export function syncHeadLayerSelection(
  scene: StageSceneState,
  selectedIds: readonly string[],
  headGlowAlwaysOn = false
): void {
  const selected = selectedIds.includes(HEAD_LAYER_ID);
  const glowActive = selected || headGlowAlwaysOn;
  scene.headLayerSelectionActive = selected;
  if (scene.headLayerGlowActive !== glowActive) {
    scene.headLayerGlowActive = glowActive;
    scene.headLayerSelectionOverlay.filters = glowActive ? [getCachedControllerGlowFilter()] : null;
  }

  const visible = glowActive && scene.headLayerClip.visible;
  scene.headLayerSelectionOverlay.visible = visible;
  scene.headLayerSelectionVisual.position.copyFrom(scene.headLayerClip.position);
  scene.headLayerSelectionVisual.rotation = scene.headLayerClip.rotation;
  scene.headLayerSelectionVisual.scale.copyFrom(scene.headLayerClip.scale);
  scene.headLayerSelectionVisual.alpha = scene.headLayerClip.alpha;
  scene.headLayerSelectionVisual.visible = visible;
}
