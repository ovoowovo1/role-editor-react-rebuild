import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Container, Rectangle } from 'pixi.js';
import { PRECISE_SELECTION_BOUNDS_LIMIT } from '../../constants/stage';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationLayer } from '../../test/roleFixtures';
import type { StageSceneState } from './types';

const mocks = vi.hoisted(() => ({
  applyDecorationDisplayTransform: vi.fn((wrapper: Container, deco: { x: number; y: number; rotation: number; scaleX: number; scaleY: number; opacity: number; visible: boolean }) => {
    wrapper.position.set(deco.x, deco.y);
    wrapper.rotation = (deco.rotation * Math.PI) / 180;
    wrapper.scale.set(deco.scaleX, deco.scaleY);
    wrapper.alpha = deco.opacity;
    wrapper.visible = deco.visible !== false;
  }),
  createDecorationVisual: vi.fn(() => new Container()),
  getCachedControllerGlowFilter: vi.fn(() => ({ kind: 'controller-selection-filter' })),
  getCachedHoverGlowFilter: vi.fn(() => ({ kind: 'hover-highlight-filter' }))
}));

vi.mock('./pixiVisuals', () => ({
  applyDecorationDisplayTransform: mocks.applyDecorationDisplayTransform,
  createDecorationVisual: mocks.createDecorationVisual
}));

vi.mock('./stageOverlayVisuals', () => ({
  getCachedControllerGlowFilter: mocks.getCachedControllerGlowFilter,
  getCachedHoverGlowFilter: mocks.getCachedHoverGlowFilter
}));

import {
  clearStageDecorationHover,
  hideHoverHighlight,
  hideSelectionDragController,
  syncHeadLayerSelection,
  syncHoverHighlight,
  syncSelectionDragController,
  syncSelectionDragControllerVisuals
} from './selectionControllerSync';

function makeScene(): StageSceneState {
  return {
    selectionDragController: new Container(),
    selectionDragControllerGraphic: { clear: vi.fn(), beginFill: vi.fn(), drawRect: vi.fn(), endFill: vi.fn() },
    selectionDragControllerVisuals: new Container(),
    hoverHighlightOverlay: new Container(),
    hoverHighlightDecoId: null,
    hoverHighlightDisplayKey: '',
    hoverHighlightVisual: null,
    selectionDragVisualKey: '',
    selectionDragVisualsById: new Map(),
    selectionDragVisualDisplayKeysById: new Map(),
    selectionDragTargetId: null,
    headLayerClip: new Container(),
    headLayerSelectionOverlay: new Container(),
    headLayerSelectionVisual: new Container(),
    headLayerSelectionActive: false,
    headLayerGlowActive: false,
    failedTextures: new Set()
  } as unknown as StageSceneState;
}

describe('selection controller visuals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createDecorationVisual.mockImplementation(() => new Container());
  });

  function makeLargeSelection() {
    return Array.from({ length: PRECISE_SELECTION_BOUNDS_LIMIT + 1 }, (_, i) =>
      makeDecorationLayer(`layer-${i}`, { x: i, y: -2 * i })
    );
  }

  it('keeps selectionDragController visual-only and skips unchanged large overlays', () => {
    const scene = makeScene();
    const selected = makeLargeSelection();
    syncSelectionDragController(scene, selected, false);
    const clear = scene.selectionDragControllerGraphic.clear;
    const draw = scene.selectionDragControllerGraphic.drawRect;

    expect(scene.selectionDragController.visible).toBe(true);
    expect(scene.selectionDragController.eventMode).toBe('none');
    expect(scene.selectionDragController.hitArea).toBeNull();
    expect(draw).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledOnce();

    syncSelectionDragController(scene, selected.slice(), false);
    expect(clear).toHaveBeenCalledOnce();

    const transformed = [{ ...selected[0], x: 250 }, ...selected.slice(1)];
    syncSelectionDragController(scene, transformed, false);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(scene.selectionDragController.position.x).toBeCloseTo(60 + 250 / selected.length);

    const reordered = [...transformed].reverse();
    syncSelectionDragController(scene, reordered, false);
    expect(clear).toHaveBeenCalledTimes(3);
    expect(scene.selectionDragTargetId).toBe(reordered[0].id);
  });

  it('keeps cached identities separate from a caller-owned array', () => {
    const scene = makeScene();
    const selected = makeLargeSelection();
    syncSelectionDragController(scene, selected, false);
    const clear = scene.selectionDragControllerGraphic.clear;

    selected[0] = { ...selected[0], x: 500 };
    syncSelectionDragController(scene, selected, false);

    expect(clear).toHaveBeenCalledTimes(2);
    expect(scene.selectionDragController.position.x).toBeCloseTo(60 + 500 / selected.length);
  });

  it('repairs a large overlay after imperative drag movement, event changes or hit-area changes', () => {
    const scene = makeScene();
    const selected = makeLargeSelection();
    const controller = scene.selectionDragController;
    const clear = scene.selectionDragControllerGraphic.clear;
    syncSelectionDragController(scene, selected, false);
    const { x, y } = controller.position;

    controller.position.set(x + 50, y);
    syncSelectionDragController(scene, [...selected], false);
    expect(controller.position.x).toBe(x);
    expect(clear).toHaveBeenCalledTimes(2);

    controller.eventMode = 'static';
    syncSelectionDragController(scene, selected, false);
    expect(controller.eventMode).toBe('none');
    expect(clear).toHaveBeenCalledTimes(3);

    controller.hitArea = new Rectangle(0, 0, 50, 50);
    syncSelectionDragController(scene, selected, false);
    expect(controller.hitArea).toBeNull();
    expect(clear).toHaveBeenCalledTimes(4);

    syncSelectionDragController(scene, selected, true);
    expect(controller.visible).toBe(false);
    expect(controller.hitArea).toBeNull();
    syncSelectionDragController(scene, selected, false);
    expect(controller.visible).toBe(true);
    expect(clear).toHaveBeenCalledTimes(6);
  });

  it('updates transforms in place without creating or destroying visuals', () => {
    const scene = makeScene();
    const first = makeDecorationLayer('a', { assetId: 'asset-a', x: 1, y: 2 });
    const second = makeDecorationLayer('b', { assetId: 'asset-b', x: 5, y: 8 });

    syncSelectionDragControllerVisuals(scene, [first, second], 3, 4);
    const firstVisual = scene.selectionDragVisualsById.get('a')!;
    const secondVisual = scene.selectionDragVisualsById.get('b')!;
    const firstDestroy = vi.spyOn(firstVisual, 'destroy');
    const secondDestroy = vi.spyOn(secondVisual, 'destroy');

    syncSelectionDragControllerVisuals(scene, [
      { ...first, x: 20, y: -5, rotation: 90, scaleX: 2, scaleY: -3, opacity: 0.25 },
      { ...second, visible: false }
    ], 10, 10);

    expect(mocks.createDecorationVisual).toHaveBeenCalledTimes(2);
    expect(firstDestroy).not.toHaveBeenCalled();
    expect(secondDestroy).not.toHaveBeenCalled();
    expect(scene.selectionDragVisualsById.get('a')).toBe(firstVisual);
    expect(firstVisual.position).toMatchObject({ x: 10, y: -15 });
    expect(firstVisual.rotation).toBe(Math.PI / 2);
    expect(firstVisual.scale).toMatchObject({ x: 2, y: -3 });
    expect(firstVisual.alpha).toBe(0.25);
    expect(secondVisual.visible).toBe(false);
  });

  it('only replaces changed assets and incrementally removes selection visuals', () => {
    const scene = makeScene();
    const first = makeDecorationLayer('a', { assetId: 'asset-a' });
    const second = makeDecorationLayer('b', { assetId: 'asset-b' });
    syncSelectionDragControllerVisuals(scene, [first, second], 0, 0);

    const oldFirst = scene.selectionDragVisualsById.get('a')!;
    const retainedSecond = scene.selectionDragVisualsById.get('b')!;
    const oldFirstDestroy = vi.spyOn(oldFirst, 'destroy');
    const retainedDestroy = vi.spyOn(retainedSecond, 'destroy');

    syncSelectionDragControllerVisuals(
      scene,
      [{ ...first, assetId: 'asset-a-next' }, second],
      0,
      0
    );

    expect(mocks.createDecorationVisual).toHaveBeenCalledTimes(3);
    expect(oldFirstDestroy).toHaveBeenCalledOnce();
    expect(retainedDestroy).not.toHaveBeenCalled();
    expect(scene.selectionDragVisualsById.get('b')).toBe(retainedSecond);

    syncSelectionDragControllerVisuals(scene, [second], 0, 0);
    expect(mocks.createDecorationVisual).toHaveBeenCalledTimes(3);
    expect(scene.selectionDragVisualsById.has('a')).toBe(false);
    expect(scene.selectionDragControllerVisuals.children).toEqual([retainedSecond]);
  });

  it('destroys all visuals when selection is cleared', () => {
    const scene = makeScene();
    syncSelectionDragControllerVisuals(scene, [makeDecorationLayer('a')], 0, 0);

    hideSelectionDragController(scene);

    expect(scene.selectionDragVisualsById.size).toBe(0);
    expect(scene.selectionDragVisualDisplayKeysById.size).toBe(0);
    expect(scene.selectionDragControllerVisuals.children).toHaveLength(0);
    expect(scene.selectionDragController.visible).toBe(false);
    expect(scene.selectionDragController.eventMode).toBe('none');
  });

  it('creates, updates in place, replaces, and hides the hover highlight overlay', () => {
    const scene = makeScene();
    const first = makeDecorationLayer('a', { assetId: 'asset-a', x: 10, y: 20 });

    syncHoverHighlight(scene, first);
    const firstVisual = scene.hoverHighlightVisual!;
    expect(scene.hoverHighlightOverlay!.visible).toBe(true);
    expect(scene.hoverHighlightOverlay!.eventMode).toBe('none');
    expect(scene.hoverHighlightDecoId).toBe('a');
    expect(mocks.createDecorationVisual).toHaveBeenCalledTimes(1);
    expect(mocks.getCachedHoverGlowFilter).toHaveBeenCalledTimes(1);
    expect(firstVisual.position).toMatchObject({ x: 10, y: 20 });

    // Same displayKey reuses visual and updates transform in place
    syncHoverHighlight(scene, { ...first, x: 40, y: -5 });
    expect(scene.hoverHighlightVisual).toBe(firstVisual);
    expect(mocks.createDecorationVisual).toHaveBeenCalledTimes(1);
    expect(firstVisual.position).toMatchObject({ x: 40, y: -5 });

    // Different asset replaces and destroys previous visual
    const destroyFirst = vi.spyOn(firstVisual, 'destroy');
    const second = makeDecorationLayer('b', { assetId: 'asset-b', x: 0, y: 0 });
    syncHoverHighlight(scene, second);
    expect(destroyFirst).toHaveBeenCalledOnce();
    expect(mocks.createDecorationVisual).toHaveBeenCalledTimes(2);
    expect(scene.hoverHighlightDecoId).toBe('b');

    // Hiding destroys active visual and resets state
    const secondVisual = scene.hoverHighlightVisual!;
    const destroySecond = vi.spyOn(secondVisual, 'destroy');
    hideHoverHighlight(scene);
    expect(destroySecond).toHaveBeenCalledOnce();
    expect(scene.hoverHighlightOverlay!.visible).toBe(false);
    expect(scene.hoverHighlightDecoId).toBeNull();
    expect(scene.hoverHighlightVisual).toBeNull();
  });

  it('renders a knockout green outline from a cloned head visual', () => {
    const scene = makeScene();
    const firstFilter = { kind: 'controller-selection-filter' };
    mocks.getCachedControllerGlowFilter.mockReturnValue(firstFilter);
    scene.headLayerClip.position.set(12, -8);
    scene.headLayerClip.rotation = Math.PI / 3;
    scene.headLayerClip.scale.set(1.5, -0.75);
    scene.headLayerClip.alpha = 0.6;
    scene.headLayerClip.visible = true;

    syncHeadLayerSelection(scene, [HEAD_LAYER_ID, 'deco-a']);
    expect(scene.headLayerSelectionActive).toBe(true);
    expect(scene.headLayerClip.filters).toBeNull();
    expect(scene.headLayerSelectionOverlay.filters).toEqual([firstFilter]);
    expect(scene.headLayerSelectionOverlay.visible).toBe(true);
    expect(scene.headLayerSelectionVisual.position).toMatchObject({ x: 12, y: -8 });
    expect(scene.headLayerSelectionVisual.rotation).toBe(Math.PI / 3);
    expect(scene.headLayerSelectionVisual.scale).toMatchObject({ x: 1.5, y: -0.75 });
    expect(scene.headLayerSelectionVisual.alpha).toBe(0.6);
    expect(scene.headLayerSelectionVisual.visible).toBe(true);
    expect(mocks.getCachedControllerGlowFilter).toHaveBeenCalledOnce();

    syncHeadLayerSelection(scene, [HEAD_LAYER_ID, 'deco-a']);
    expect(mocks.getCachedControllerGlowFilter).toHaveBeenCalledOnce();

    scene.headLayerClip.visible = false;
    syncHeadLayerSelection(scene, [HEAD_LAYER_ID]);
    expect(scene.headLayerSelectionActive).toBe(true);
    expect(scene.headLayerSelectionOverlay.visible).toBe(false);
    expect(scene.headLayerSelectionVisual.visible).toBe(false);

    syncHeadLayerSelection(scene, ['deco-a']);
    expect(scene.headLayerSelectionActive).toBe(false);
    expect(scene.headLayerSelectionOverlay.filters).toBeNull();
    expect(scene.headLayerSelectionOverlay.visible).toBe(false);
    expect(scene.headLayerClip.filters).toBeNull();
  });

  it('keeps the head outline on independently of layer selection', () => {
    const scene = makeScene();
    const firstFilter = { kind: 'controller-selection-filter' };
    mocks.getCachedControllerGlowFilter.mockReturnValue(firstFilter);
    scene.headLayerClip.visible = true;

    syncHeadLayerSelection(scene, [], true);
    expect(scene.headLayerSelectionActive).toBe(false);
    expect(scene.headLayerGlowActive).toBe(true);
    expect(scene.headLayerSelectionOverlay.filters).toEqual([firstFilter]);
    expect(scene.headLayerSelectionOverlay.visible).toBe(true);
    expect(mocks.getCachedControllerGlowFilter).toHaveBeenCalledOnce();

    syncHeadLayerSelection(scene, ['deco-a'], true);
    expect(mocks.getCachedControllerGlowFilter).toHaveBeenCalledOnce();
    expect(scene.headLayerSelectionOverlay.filters).toEqual([firstFilter]);

    syncHeadLayerSelection(scene, ['deco-a'], false);
    expect(scene.headLayerGlowActive).toBe(false);
    expect(scene.headLayerSelectionOverlay.filters).toBeNull();
    expect(scene.headLayerSelectionOverlay.visible).toBe(false);
  });

  it('hides an always-on outline while the head is hidden and restores it when visible', () => {
    const scene = makeScene();
    scene.headLayerClip.visible = false;
    syncHeadLayerSelection(scene, [], true);
    expect(scene.headLayerGlowActive).toBe(true);
    expect(scene.headLayerSelectionOverlay.visible).toBe(false);

    scene.headLayerClip.visible = true;
    syncHeadLayerSelection(scene, [], true);
    expect(scene.headLayerSelectionOverlay.visible).toBe(true);
  });
});

it('clears decoration hover immediately without clearing selection or another tool cursor', () => {
  const scene = makeScene();
  scene.decorationInteractionEnabled = true;
  syncSelectionDragController(scene, [makeDecorationLayer('selected')], false);
  syncHoverHighlight(scene, makeDecorationLayer('hovered'));
  const canvas = { style: { cursor: 'pointer' } } as HTMLCanvasElement;
  expect(clearStageDecorationHover(scene, canvas)).toBe(true);
  expect(scene.hoverHighlightDecoId).toBeNull();
  expect(scene.hoverHighlightOverlay?.visible).toBe(false);
  expect(scene.selectionDragController.visible).toBe(true);
  expect(canvas.style.cursor).toBe('');
  expect(clearStageDecorationHover(scene, canvas)).toBe(false);
  canvas.style.cursor = 'crosshair';
  expect(clearStageDecorationHover(scene, canvas)).toBe(false);
  expect(canvas.style.cursor).toBe('crosshair');
  scene.decorationInteractionEnabled = false;
  canvas.style.cursor = 'pointer';
  expect(clearStageDecorationHover(scene, canvas)).toBe(false);
  expect(canvas.style.cursor).toBe('pointer');
});
