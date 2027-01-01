import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FederatedPointerEvent } from 'pixi.js';
import type { BrushDrawState, DragState, StageRuntimeRefs, StageSceneState } from './types';

const mocks = vi.hoisted(() => ({
  appendBrushFillPoint: vi.fn(),
  beginBrushFillDraw: vi.fn(),
  commitBrushFillDraw: vi.fn(),
  commitDecorationDrag: vi.fn(),
  updateDecorationDrag: vi.fn()
}));

vi.mock('./brushFillInteractions', () => ({
  appendBrushFillPoint: mocks.appendBrushFillPoint,
  beginBrushFillDraw: mocks.beginBrushFillDraw,
  commitBrushFillDraw: mocks.commitBrushFillDraw
}));

vi.mock('./dragInteractions', () => ({
  beginDecorationDrag: vi.fn(),
  commitDecorationDrag: mocks.commitDecorationDrag,
  updateDecorationDrag: mocks.updateDecorationDrag
}));

vi.mock('./stageOverlayVisuals', () => ({
  getCachedControllerGlowFilter: vi.fn(() => ({})),
  getCachedHoverGlowFilter: vi.fn(() => ({ kind: 'hover-glow' }))
}));

vi.mock('./pixiVisuals', () => ({
  applyDecorationDisplayTransform: vi.fn(),
  createDecorationVisual: vi.fn(() => new Container()),
  createDisguiseEntryDisplay: vi.fn(() => new Container())
}));

import { Container, Rectangle, Sprite } from 'pixi.js';
import { makeRoleDocument } from '../../test/roleFixtures';
import { buildDecorationHitIndex } from './decorationHitIndex';
import { beginDecorationDrag } from './dragInteractions';
import { createStagePointerHandlers } from './stageInteractions';

interface RafHarness {
  runNext(): void;
  pendingCount(): number;
}

function installRafHarness(): RafHarness {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    })
  );
  vi.stubGlobal(
    'cancelAnimationFrame',
    vi.fn((id: number) => {
      callbacks.delete(id);
    })
  );

  return {
    runNext() {
      const entry = callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
      if (!entry) throw new Error('No animation frame is pending');
      callbacks.delete(entry[0]);
      entry[1](0);
    },
    pendingCount() {
      return callbacks.size;
    }
  };
}

function pointerEvent(x: number, y: number, target: object, currentTarget: object, pointerId?: number): FederatedPointerEvent {
  return {
    global: { x, y },
    target,
    currentTarget,
    pointerId
  } as unknown as FederatedPointerEvent;
}

function makeRuntimeRefs(): StageRuntimeRefs {
  return {
    roleRef: { current: { decorations: [] } },
    selectedIdsRef: { current: ['selected'] },
    selectedReferenceImageIdRef: { current: null },
    callbacksRef: {
      current: {
        onCommitDrag: vi.fn(),
        onClearSelection: vi.fn()
      }
    },
    brushFillRef: {
      current: {
        active: false,
        brushSize: 18,
        mask: { points: [] }
      }
    },
    sceneRef: { current: null },
    dragRef: { current: null },
    brushDrawRef: { current: null }
  } as unknown as StageRuntimeRefs;
}

describe('stage pointer interactions', () => {
  let raf: RafHarness;

  beforeEach(() => {
    vi.clearAllMocks();
    raf = installRafHarness();
    mocks.appendBrushFillPoint.mockReturnValue(true);
    mocks.updateDecorationDrag.mockReturnValue(true);
    mocks.commitBrushFillDraw.mockReturnValue(false);
    mocks.commitDecorationDrag.mockImplementation((refs: StageRuntimeRefs) => {
      const hadActiveDrag = Boolean(refs.dragRef.current);
      refs.dragRef.current = null;
      return hadActiveDrag;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('coalesces drag moves to one update per animation frame and flushes pointer-up', () => {
    const refs = makeRuntimeRefs();
    refs.dragRef.current = {} as DragState;
    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    const decoration = {};

    handlers.handlePointerDown(pointerEvent(0, 0, decoration, stage));
    handlers.handleMove(pointerEvent(5, 6, decoration, stage));
    handlers.handleMove(pointerEvent(8, 9, decoration, stage));

    expect(mocks.updateDecorationDrag).not.toHaveBeenCalled();
    expect(raf.pendingCount()).toBe(1);

    raf.runNext();
    expect(mocks.updateDecorationDrag).toHaveBeenCalledTimes(1);
    expect(mocks.updateDecorationDrag).toHaveBeenLastCalledWith({ x: 8, y: 9 }, refs);

    handlers.handleMove(pointerEvent(10, 11, decoration, stage));
    handlers.handleUp(pointerEvent(12, 13, decoration, stage));

    expect(raf.pendingCount()).toBe(0);
    expect(mocks.updateDecorationDrag).toHaveBeenCalledTimes(2);
    expect(mocks.updateDecorationDrag).toHaveBeenLastCalledWith({ x: 12, y: 13 }, refs);
    expect(mocks.commitDecorationDrag).toHaveBeenCalledOnce();
  });

  it('cancels only the active decoration pointer and discards its scheduled movement', () => {
    const refs = makeRuntimeRefs();
    refs.dragRef.current = { visual: { kind: 'direct' } } as DragState;
    const render = vi.fn();
    const handlers = createStagePointerHandlers(refs, render);
    const stage = {};
    handlers.handlePointerDown(pointerEvent(0, 0, stage, stage, 1));
    handlers.handleMove(pointerEvent(10, 11, stage, stage, 1));
    expect(raf.pendingCount()).toBe(1);
    handlers.handlePointerDown(pointerEvent(5, 6, stage, stage, 2));
    handlers.handleNativeCancel({ pointerId: 2 } as PointerEvent);
    expect(mocks.commitDecorationDrag).not.toHaveBeenCalled();
    expect(raf.pendingCount()).toBe(1);
    handlers.handleNativeCancel({ pointerId: 1 } as PointerEvent);
    expect(mocks.commitDecorationDrag).toHaveBeenCalledExactlyOnceWith(refs, true);
    expect(mocks.updateDecorationDrag).not.toHaveBeenCalled();
    expect(raf.pendingCount()).toBe(0);
    expect(render).toHaveBeenCalledOnce();
    handlers.handleNativeCancel({ pointerId: 1 } as PointerEvent);
    expect(mocks.commitDecorationDrag).toHaveBeenCalledOnce();
  });

  it('ignores movement and release from another pointer during a drag', () => {
    const refs = makeRuntimeRefs();
    refs.dragRef.current = { visual: { kind: 'direct' } } as DragState;
    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    handlers.handlePointerDown(pointerEvent(0, 0, stage, stage, 1));
    handlers.handleMove(pointerEvent(8, 9, stage, stage, 1));
    const other = pointerEvent(80, 90, stage, stage, 2);
    handlers.handlePointerDown(other);
    handlers.handleMove(other);
    handlers.handleUp(other);
    handlers.handleUpOutside(other);
    handlers.handleCancel(other);
    expect(mocks.commitDecorationDrag).not.toHaveBeenCalled();
    expect(raf.pendingCount()).toBe(1);
    raf.runNext();
    expect(mocks.updateDecorationDrag).toHaveBeenCalledExactlyOnceWith({ x: 8, y: 9 }, refs);
    handlers.handleUp(pointerEvent(10, 11, stage, stage, 1));
    expect(mocks.updateDecorationDrag).toHaveBeenLastCalledWith({ x: 10, y: 11 }, refs);
    expect(mocks.commitDecorationDrag).toHaveBeenCalledOnce();
    expect(raf.pendingCount()).toBe(0);
  });

  it('pairs the latest cursor with the drag frame and flushes the final position on pointer-up', () => {
    const refs = makeRuntimeRefs();
    refs.sceneRef.current = { disguiseRoot: new Container() } as StageSceneState;
    refs.dragRef.current = { visual: { kind: 'direct' } } as DragState;
    refs.callbacksRef.current.onCollabDragPreview = vi.fn();
    const cursor = vi.fn();
    refs.callbacksRef.current.onCollabCursorMove = cursor;
    const handlers = createStagePointerHandlers(refs, undefined, true);
    const stage = {};
    handlers.handleMove(pointerEvent(5, 6, stage, stage));
    handlers.handleMove(pointerEvent(8, 9, stage, stage));
    expect(cursor).not.toHaveBeenCalled();
    expect(raf.pendingCount()).toBe(1);
    raf.runNext();
    expect(mocks.updateDecorationDrag).toHaveBeenLastCalledWith({ x: 8, y: 9 }, refs, { x: 8, y: 9 });

    handlers.handleMove(pointerEvent(10, 11, stage, stage));
    handlers.handlePointerLeave();
    expect(cursor).toHaveBeenCalledWith(null);
    raf.runNext();
    expect(mocks.updateDecorationDrag).toHaveBeenLastCalledWith({ x: 10, y: 11 }, refs);
    handlers.handleUp(pointerEvent(12, 13, stage, stage));
    expect(mocks.updateDecorationDrag).toHaveBeenLastCalledWith({ x: 12, y: 13 }, refs);
    expect(mocks.commitDecorationDrag).toHaveBeenCalledOnce();
  });

  it('uses the same frame scheduler for brush strokes and commits the final point', () => {
    const refs = makeRuntimeRefs();
    refs.brushFillRef.current.active = true;
    mocks.beginBrushFillDraw.mockImplementation((_position, runtimeRefs: StageRuntimeRefs) => {
      runtimeRefs.brushDrawRef.current = { points: [] } as BrushDrawState;
      return true;
    });
    mocks.commitBrushFillDraw.mockImplementation((runtimeRefs: StageRuntimeRefs) => {
      runtimeRefs.brushDrawRef.current = null;
      return true;
    });

    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    handlers.handlePointerDown(pointerEvent(1, 2, stage, stage));
    handlers.handleMove(pointerEvent(3, 4, stage, stage));
    handlers.handleMove(pointerEvent(5, 6, stage, stage));

    expect(mocks.appendBrushFillPoint).not.toHaveBeenCalled();
    raf.runNext();
    expect(mocks.appendBrushFillPoint).toHaveBeenLastCalledWith({ x: 5, y: 6 }, refs);

    handlers.handleMove(pointerEvent(7, 8, stage, stage));
    handlers.handleUp(pointerEvent(9, 10, stage, stage));

    expect(mocks.appendBrushFillPoint).toHaveBeenLastCalledWith({ x: 9, y: 10 }, refs);
    expect(mocks.commitBrushFillDraw).toHaveBeenCalledOnce();
    expect(mocks.commitDecorationDrag).not.toHaveBeenCalled();
  });

  it('cancels a pending frame when the scene is disposed', () => {
    const refs = makeRuntimeRefs();
    refs.dragRef.current = {} as DragState;
    const handlers = createStagePointerHandlers(refs);
    const stage = {};

    handlers.handlePointerDown(pointerEvent(0, 0, stage, stage));
    handlers.handleMove(pointerEvent(10, 10, stage, stage));
    expect(raf.pendingCount()).toBe(1);

    handlers.dispose();
    expect(raf.pendingCount()).toBe(0);
    expect(mocks.updateDecorationDrag).not.toHaveBeenCalled();
  });

  it('clears selection only for an unmoved click on the empty stage', () => {
    const refs = makeRuntimeRefs();
    const handlers = createStagePointerHandlers(refs);
    const stage = {};

    handlers.handlePointerDown(pointerEvent(2, 3, stage, stage));
    handlers.handleUp(pointerEvent(2, 3, stage, stage));

    expect(refs.callbacksRef.current.onClearSelection).toHaveBeenCalledOnce();
    expect(raf.pendingCount()).toBe(0);
  });

  it('does not treat a click on an image display as an empty-stage click', () => {
    const refs = makeRuntimeRefs();
    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    const image = {};

    handlers.handlePointerDown(pointerEvent(2, 3, image, stage));
    handlers.handleUp(pointerEvent(2, 3, image, stage));

    expect(refs.callbacksRef.current.onClearSelection).not.toHaveBeenCalled();
  });

  it('selects and immediately starts dragging an unselected decoration hit via spatial index', () => {
    const refs = makeRuntimeRefs();
    const onSelectDecoration = vi.fn();
    refs.callbacksRef.current.onSelectDecoration = onSelectDecoration;
    const disguiseRoot = new Container();
    const hitContainer = new Container();
    hitContainer.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const deco = {
      id: 'deco-a',
      code: 'c1',
      assetId: 'a1',
      name: 'Deco A',
      x: 50,
      y: 60,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([['deco-a', { container: hitContainer, displayKey: 'k', transformKey: 't' }]]);
    refs.roleRef.current = makeRoleDocument({ decorations: [deco] });
    refs.sceneRef.current = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationHitIndex: buildDecorationHitIndex([deco], decoDisplays)
    } as StageSceneState;

    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    handlers.handlePointerDown(pointerEvent(50, 60, stage, stage));

    expect(beginDecorationDrag).toHaveBeenCalledWith('deco-a', { x: 50, y: 60 }, disguiseRoot, refs, ['deco-a']);
    expect(onSelectDecoration).not.toHaveBeenCalled();
    raf.runNext();
    expect(onSelectDecoration).toHaveBeenCalledWith('deco-a', false);

    handlers.handleUp(pointerEvent(50, 60, stage, stage));
    expect(refs.callbacksRef.current.onClearSelection).not.toHaveBeenCalled();
  });

  it('supports shift-click additive multi-selection and drag on the stage', () => {
    const refs = makeRuntimeRefs();
    const onSelectDecoration = vi.fn();
    refs.callbacksRef.current.onSelectDecoration = onSelectDecoration;
    refs.selectedIdsRef.current = ['deco-a'];
    const disguiseRoot = new Container();
    const hitContainer = new Container();
    hitContainer.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const decoB = {
      id: 'deco-b',
      code: 'c2',
      assetId: 'a2',
      name: 'Deco B',
      x: 100,
      y: 100,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([['deco-b', { container: hitContainer, displayKey: 'k', transformKey: 't' }]]);
    refs.roleRef.current = makeRoleDocument({ decorations: [decoB] });
    refs.sceneRef.current = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationHitIndex: buildDecorationHitIndex([decoB], decoDisplays)
    } as StageSceneState;

    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    const shiftDown = {
      ...pointerEvent(100, 100, stage, stage),
      shiftKey: true
    } as unknown as FederatedPointerEvent;

    handlers.handlePointerDown(shiftDown);

    expect(refs.selectedIdsRef.current).toEqual(['deco-a', 'deco-b']);
    expect(beginDecorationDrag).toHaveBeenCalledWith('deco-b', { x: 100, y: 100 }, disguiseRoot, refs, ['deco-a', 'deco-b']);
    raf.runNext();
    expect(onSelectDecoration).toHaveBeenCalledWith('deco-b', true);
  });

  it('supports marquee box selection when dragging on empty stage', () => {
    const refs = makeRuntimeRefs();
    const onSelectMultipleDecorations = vi.fn();
    refs.callbacksRef.current.onSelectMultipleDecorations = onSelectMultipleDecorations;
    const disguiseRoot = new Container();
    const hitContainerA = new Container();
    hitContainerA.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const hitContainerB = new Container();
    hitContainerB.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const decoA = {
      id: 'deco-a',
      code: 'c1',
      assetId: 'a1',
      name: 'Deco A',
      x: 20,
      y: 20,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoB = {
      id: 'deco-b',
      code: 'c2',
      assetId: 'a2',
      name: 'Deco B',
      x: 60,
      y: 60,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([
      ['deco-a', { container: hitContainerA, displayKey: 'k1', transformKey: 't1' }],
      ['deco-b', { container: hitContainerB, displayKey: 'k2', transformKey: 't2' }]
    ]);
    refs.roleRef.current = makeRoleDocument({ decorations: [decoB, decoA] });
    refs.sceneRef.current = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationsById: new Map([
        ['deco-a', decoA],
        ['deco-b', decoB]
      ]),
      decorationHitIndex: buildDecorationHitIndex([decoB, decoA], decoDisplays),
      headLayerClip: Object.assign(new Container(), { visible: false }),
      headLayerSelectionOverlay: Object.assign(new Container(), { visible: false }),
      headLayerSelectionVisual: new Container(),
      selectionDragController: Object.assign(new Container(), { visible: false }),
      selectionDragVisualsById: new Map(),
      selectionDragVisualDisplayKeysById: new Map(),
      selectionDragControllerVisuals: new Container()
    } as StageSceneState;

    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    handlers.handlePointerDown(pointerEvent(0, 0, stage, stage));
    handlers.handleMove(pointerEvent(80, 80, stage, stage));
    raf.runNext();
    handlers.handleUp(pointerEvent(80, 80, stage, stage));

    expect(onSelectMultipleDecorations).toHaveBeenCalledWith(['deco-b', 'deco-a']);
  });

  it('switches selection when clicking a different deco while another is already selected', () => {
    const refs = makeRuntimeRefs();
    const onSelectDecoration = vi.fn();
    refs.callbacksRef.current.onSelectDecoration = onSelectDecoration;
    refs.selectedIdsRef.current = ['deco-a'];

    const disguiseRoot = new Container();
    const containerA = new Container();
    containerA.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const containerB = new Container();
    containerB.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const decoA = {
      id: 'deco-a',
      code: 'c1',
      assetId: 'a1',
      name: 'A',
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoB = {
      id: 'deco-b',
      code: 'c2',
      assetId: 'a2',
      name: 'B',
      x: 15,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([
      ['deco-a', { container: containerA, displayKey: 'k1', transformKey: 't1' }],
      ['deco-b', { container: containerB, displayKey: 'k2', transformKey: 't2' }]
    ]);
    refs.roleRef.current = makeRoleDocument({ decorations: [decoB, decoA] });
    refs.sceneRef.current = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationsById: new Map([
        ['deco-a', decoA],
        ['deco-b', decoB]
      ]),
      decorationHitIndex: buildDecorationHitIndex([decoB, decoA], decoDisplays)
    } as StageSceneState;

    const handlers = createStagePointerHandlers(refs);
    const stage = {};
    handlers.handlePointerDown(pointerEvent(15, 0, stage, stage));

    expect(refs.selectedIdsRef.current).toEqual(['deco-b']);
    expect(beginDecorationDrag).toHaveBeenCalledWith('deco-b', { x: 15, y: 0 }, disguiseRoot, refs, ['deco-b']);
    raf.runNext();
    expect(onSelectDecoration).toHaveBeenCalledWith('deco-b', false);
  });

  it('passes through unselected reference images to hit decos, while preserving selected reference image clicks', () => {
    const refs = makeRuntimeRefs();
    const onSelectDecoration = vi.fn();
    refs.callbacksRef.current.onSelectDecoration = onSelectDecoration;
    refs.selectedIdsRef.current = [];
    refs.selectedReferenceImageIdRef.current = null;

    const disguiseRoot = new Container();
    const refContainer = new Container();
    const decoContainer = new Container();
    decoContainer.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const deco = {
      id: 'deco-a',
      code: 'c1',
      assetId: 'a1',
      name: 'A',
      x: 30,
      y: 30,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([['deco-a', { container: decoContainer, displayKey: 'k1', transformKey: 't1' }]]);
    refs.roleRef.current = makeRoleDocument({ decorations: [deco] });
    refs.sceneRef.current = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationsById: new Map([['deco-a', deco]]),
      referenceImageDisplays: new Map([['ref-1', { container: refContainer, sprite: new Sprite(), displayKey: 'img' }]]),
      decorationHitIndex: buildDecorationHitIndex([deco], decoDisplays)
    } as StageSceneState;

    const handlers = createStagePointerHandlers(refs);
    const stage = {};

    // Unselected reference image passes through to hit deco-a
    handlers.handlePointerDown(pointerEvent(30, 30, refContainer, stage));
    expect(beginDecorationDrag).toHaveBeenCalledWith('deco-a', { x: 30, y: 30 }, disguiseRoot, refs, ['deco-a']);
    raf.runNext();
    expect(onSelectDecoration).toHaveBeenCalledWith('deco-a', false);

    // Selected reference image blocks deco hit-test and does not clear selection
    vi.mocked(beginDecorationDrag).mockClear();
    refs.selectedReferenceImageIdRef.current = 'ref-1';
    handlers.handlePointerDown(pointerEvent(30, 30, refContainer, stage));
    handlers.handleUp(pointerEvent(30, 30, refContainer, stage));
    expect(beginDecorationDrag).not.toHaveBeenCalled();
    expect(refs.callbacksRef.current.onClearSelection).not.toHaveBeenCalled();
  });

  it('updates hover highlight and pointer cursor on idle move and clears on leave', () => {
    const refs = makeRuntimeRefs();
    const fakeCanvas = { style: { cursor: '' } } as unknown as HTMLCanvasElement;
    refs.canvasViewRef = { current: fakeCanvas };
    refs.selectedIdsRef.current = ['deco-selected'];

    const disguiseRoot = new Container();
    const containerSelected = new Container();
    containerSelected.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const containerOther = new Container();
    containerOther.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const decoSelected = {
      id: 'deco-selected',
      code: 'c1',
      assetId: 'a1',
      name: 'Sel',
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoOther = {
      id: 'deco-other',
      code: 'c2',
      assetId: 'a2',
      name: 'Other',
      x: 50,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([
      ['deco-selected', { container: containerSelected, displayKey: 'k1', transformKey: 't1' }],
      ['deco-other', { container: containerOther, displayKey: 'k2', transformKey: 't2' }]
    ]);
    const hoverOverlay = new Container();
    hoverOverlay.visible = false;
    refs.roleRef.current = makeRoleDocument({ decorations: [decoOther, decoSelected] });
    const scene = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationsById: new Map([
        ['deco-selected', decoSelected],
        ['deco-other', decoOther]
      ]),
      decorationHitIndex: buildDecorationHitIndex([decoOther, decoSelected], decoDisplays),
      hoverHighlightOverlay: hoverOverlay,
      hoverHighlightDecoId: null,
      hoverHighlightDisplayKey: '',
      hoverHighlightVisual: null,
      failedTextures: new Set()
    } as unknown as StageSceneState;
    refs.sceneRef.current = scene;

    const onRenderRequest = vi.fn();
    const handlers = createStagePointerHandlers(refs, onRenderRequest);
    const stage = {};

    // Hovering unselected deco shows hover overlay + pointer cursor
    handlers.handleMove(pointerEvent(50, 0, stage, stage));
    raf.runNext();
    expect(fakeCanvas.style.cursor).toBe('pointer');
    expect(hoverOverlay.visible).toBe(true);
    expect(scene.hoverHighlightDecoId).toBe('deco-other');
    expect(onRenderRequest).toHaveBeenCalledTimes(1);

    // Hovering already-selected deco keeps pointer cursor but hides blue hover overlay
    handlers.handleMove(pointerEvent(0, 0, stage, stage));
    raf.runNext();
    expect(fakeCanvas.style.cursor).toBe('pointer');
    expect(hoverOverlay.visible).toBe(false);
    expect(scene.hoverHighlightDecoId).toBeNull();

    // Moving to empty space clears pointer cursor
    handlers.handleMove(pointerEvent(200, 200, stage, stage));
    raf.runNext();
    expect(fakeCanvas.style.cursor).toBe('');

    // Re-hover then leave clears both cursor and overlay
    handlers.handleMove(pointerEvent(50, 0, stage, stage));
    raf.runNext();
    expect(hoverOverlay.visible).toBe(true);
    handlers.handlePointerLeave();
    expect(hoverOverlay.visible).toBe(false);
    expect(fakeCanvas.style.cursor).toBe('');
  });

  it('blocks lower decos inside a selected upper deco glow margin during hover and click', () => {
    const refs = makeRuntimeRefs();
    const onSelectDecoration = vi.fn();
    refs.callbacksRef.current.onSelectDecoration = onSelectDecoration;
    const fakeCanvas = { style: { cursor: '' } } as unknown as HTMLCanvasElement;
    refs.canvasViewRef = { current: fakeCanvas };
    refs.selectedIdsRef.current = ['deco-top'];

    const disguiseRoot = new Container();
    const containerTop = new Container();
    containerTop.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const containerBottom = new Container();
    containerBottom.getLocalBounds = () => new Rectangle(-30, -30, 60, 60);
    const decoTop = {
      id: 'deco-top',
      code: 'c1',
      assetId: 'a1',
      name: 'Top',
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoBottom = {
      id: 'deco-bottom',
      code: 'c2',
      assetId: 'a2',
      name: 'Bottom',
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([
      ['deco-top', { container: containerTop, displayKey: 'k1', transformKey: 't1' }],
      ['deco-bottom', { container: containerBottom, displayKey: 'k2', transformKey: 't2' }]
    ]);
    const hoverOverlay = new Container();
    hoverOverlay.visible = false;
    refs.roleRef.current = makeRoleDocument({ decorations: [decoTop, decoBottom] });
    const scene = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationsById: new Map([
        ['deco-top', decoTop],
        ['deco-bottom', decoBottom]
      ]),
      decorationHitIndex: buildDecorationHitIndex([decoTop, decoBottom], decoDisplays, ['deco-bottom', 'deco-top']),
      hoverHighlightOverlay: hoverOverlay,
      hoverHighlightDecoId: null,
      hoverHighlightDisplayKey: '',
      hoverHighlightVisual: null,
      failedTextures: new Set()
    } as unknown as StageSceneState;
    refs.sceneRef.current = scene;

    const handlers = createStagePointerHandlers(refs);
    const stage = {};

    // Hovering within deco-top's +4px glow halo (x=12) over deco-bottom does NOT highlight deco-bottom
    handlers.handleMove(pointerEvent(12, 0, stage, stage));
    raf.runNext();
    expect(fakeCanvas.style.cursor).toBe('pointer');
    expect(hoverOverlay.visible).toBe(false);
    expect(scene.hoverHighlightDecoId).toBeNull();

    // Clicking within deco-top's +4px glow halo drags deco-top instead of switching to deco-bottom
    handlers.handlePointerDown(pointerEvent(12, 0, stage, stage));
    expect(beginDecorationDrag).toHaveBeenCalledWith('deco-top', { x: 12, y: 0 }, disguiseRoot, refs);
    expect(onSelectDecoration).not.toHaveBeenCalled();

    // Clicking outside deco-top's bounds + 4px glow (x=22) selects exposed deco-bottom
    vi.mocked(beginDecorationDrag).mockClear();
    handlers.handlePointerDown(pointerEvent(22, 0, stage, stage));
    raf.runNext();
    expect(refs.selectedIdsRef.current).toEqual(['deco-bottom']);
    expect(onSelectDecoration).toHaveBeenCalledWith('deco-bottom', false);
  });

  it('ignores non-primary mouse buttons and blocks empty-stage marquee/clear when stageDecoClickSelect is false', () => {
    const refs = makeRuntimeRefs();
    refs.stageDecoClickSelectRef = { current: false };
    const disguiseRoot = new Container();
    const hitContainer = new Container();
    hitContainer.getLocalBounds = () => new Rectangle(-10, -10, 20, 20);
    const deco = {
      id: 'deco-a',
      code: 'c1',
      assetId: 'a1',
      name: 'A',
      x: 50,
      y: 50,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    };
    const decoDisplays = new Map([['deco-a', { container: hitContainer, displayKey: 'k', transformKey: 't' }]]);
    refs.roleRef.current = makeRoleDocument({ decorations: [deco] });
    refs.sceneRef.current = {
      disguiseRoot,
      decorationInteractionEnabled: true,
      decoDisplays,
      decorationHitIndex: buildDecorationHitIndex([deco], decoDisplays)
    } as StageSceneState;

    const handlers = createStagePointerHandlers(refs);
    const stage = {};

    // Empty-stage click with stageDecoClickSelect === false must not clear selection
    handlers.handlePointerDown(pointerEvent(0, 0, stage, stage));
    handlers.handleUp(pointerEvent(0, 0, stage, stage));
    expect(refs.callbacksRef.current.onClearSelection).not.toHaveBeenCalled();

    // Right-click on decoration must not start a drag even when click-select is enabled
    refs.stageDecoClickSelectRef.current = true;
    const rightClick = { ...pointerEvent(50, 50, stage, stage), button: 2 } as unknown as FederatedPointerEvent;
    handlers.handlePointerDown(rightClick);
    expect(beginDecorationDrag).not.toHaveBeenCalled();
  });
});
