import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Container, type Filter } from 'pixi.js';
import { EMPTY_PIN_OUTLINE_DRAFT } from '../../types/pinOutline';
import { LIVE_MULTI_DRAG_ITEM_LIMIT } from '../../constants/stage';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { beginDecorationDrag, beginReferenceImageDrag, commitDecorationDrag, updateDecorationDrag } from './dragInteractions';
import type { StageRuntimeRefs, StageSceneState } from './types';

const mocks = vi.hoisted(() => ({
  isDecorationDisplaySyncCurrent: vi.fn(() => false),
  createLargeMultiDragPreview: vi.fn((_width: number, _height: number) => new Container()),
  setDecorationInteractionEnabled: vi.fn(),
  syncDisguiseChildOrder: vi.fn(),
  syncSelectionControllerForIds: vi.fn()
}));

vi.mock('./sceneSync', () => ({
  isDecorationDisplaySyncCurrent: mocks.isDecorationDisplaySyncCurrent,
  setDecorationInteractionEnabled: mocks.setDecorationInteractionEnabled,
  syncDisguiseChildOrder: mocks.syncDisguiseChildOrder,
  syncSelectionControllerForIds: mocks.syncSelectionControllerForIds
}));

vi.mock('./stageOverlayVisuals', () => ({ createLargeMultiDragPreview: mocks.createLargeMultiDragPreview }));

function makeRefs(scene: StageSceneState, visual: Container): StageRuntimeRefs {
  return {
    roleRef: { current: makeRoleDocument({ decorations: [], layerOrder: [HEAD_LAYER_ID] }) },
    selectedIdsRef: { current: ['deco-a'] },
    selectedReferenceImageIdRef: { current: null },
    callbacksRef: {
      current: {
        onCommitDrag: vi.fn(),
        onClearSelection: vi.fn()
      }
    },
    brushFillRef: { current: { active: false, brushSize: 18, mask: { points: [] } } },
    pinOutlineRef: { current: { mode: 'off', draft: EMPTY_PIN_OUTLINE_DRAFT } },
    pinOutlineDragRef: { current: null },
    sceneRef: { current: scene },
    dragRef: {
      current: {
        selectionIds: ['deco-a'],
        offsetX: 0,
        offsetY: 0,
        controllerStartX: 0,
        controllerStartY: 0,
        visual: {
          kind: 'direct',
          container: visual,
          startX: 0,
          startY: 0
        }
      }
    },
    brushDrawRef: { current: null }
  } as StageRuntimeRefs;
}

function makeMultiDragRefs(): { refs: StageRuntimeRefs; scene: StageSceneState; children: Container[] } {
  const disguiseRoot = new Container();
  const selectionDragController = new Container();
  const brushFillOverlay = new Container();
  const headLayerSelectionOverlay = new Container();
  const a = new Container();
  const b = new Container();
  const c = new Container();
  a.position.set(10, 20);
  b.position.set(0, 0);
  c.position.set(-10, -20);
  disguiseRoot.addChild(c, b, a, selectionDragController, brushFillOverlay, headLayerSelectionOverlay);

  const scene = {
    disguiseRoot,
    selectionDragController,
    brushFillOverlay,
    headLayerSelectionOverlay,
    decoDisplays: new Map([
      ['a', { container: a }],
      ['b', { container: b }],
      ['c', { container: c }]
    ]),
    decorationsById: new Map(),
    decorationInteractionEnabled: true
  } as unknown as StageSceneState;
  const role = makeRoleDocument({
    decorations: [makeDecorationLayer('a', { x: 10, y: 20 }), makeDecorationLayer('b'), makeDecorationLayer('c', { x: -10, y: -20 })],
    layerOrder: ['a', 'b', 'c', HEAD_LAYER_ID]
  });
  const refs: StageRuntimeRefs = {
    roleRef: { current: role },
    selectedIdsRef: { current: ['a', 'c'] },
    selectedReferenceImageIdRef: { current: null },
    callbacksRef: {
      current: {
        onCommitDrag: vi.fn(),
        onClearSelection: vi.fn()
      }
    },
    brushFillRef: { current: { active: false, brushSize: 18, mask: { points: [] } } },
    pinOutlineRef: { current: { mode: 'off', draft: EMPTY_PIN_OUTLINE_DRAFT } },
    pinOutlineDragRef: { current: null },
    sceneRef: { current: scene },
    dragRef: { current: null },
    brushDrawRef: { current: null }
  } as StageRuntimeRefs;
  return { refs, scene, children: [...disguiseRoot.children] as Container[] };
}

function makeReferenceImageRefs(selectedId: string | null): StageRuntimeRefs {
  const disguiseRoot = new Container();
  const image = new Container();
  image.position.set(12, 8);
  const selectionDragController = new Container();
  disguiseRoot.addChild(image, selectionDragController);
  const scene = {
    disguiseRoot,
    selectionDragController,
    referenceImageDisplays: new Map([['ref-a', { container: image }]])
  } as unknown as StageSceneState;
  return {
    roleRef: { current: makeRoleDocument({ decorations: [], positionRange: 100 }) },
    selectedIdsRef: { current: [] },
    selectedReferenceImageIdRef: { current: selectedId },
    callbacksRef: {
      current: {
        onCommitDrag: vi.fn(),
        onClearSelection: vi.fn()
      }
    },
    brushFillRef: { current: { active: false, brushSize: 18, mask: { points: [] } } },
    pinOutlineRef: { current: { mode: 'off', draft: EMPTY_PIN_OUTLINE_DRAFT } },
    pinOutlineDragRef: { current: null },
    sceneRef: { current: scene },
    dragRef: { current: null },
    brushDrawRef: { current: null }
  } as StageRuntimeRefs;
}

describe('decoration drag commit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the current indexed decoration for single drag without scanning the role', () => {
    const { refs, scene } = makeMultiDragRefs();
    const current = refs.roleRef.current.decorations;
    const filter = vi.spyOn(current, 'filter');
    scene.decorationsById.set('a', current[0]);
    refs.selectedIdsRef.current = ['a'];
    mocks.isDecorationDisplaySyncCurrent.mockReturnValueOnce(true);

    beginDecorationDrag('a', { x: 10, y: 20 }, scene.disguiseRoot, refs);
    expect(filter).not.toHaveBeenCalled();
    expect(refs.dragRef.current?.selectionIds).toEqual(['a']);
    expect(refs.dragRef.current?.visual).toMatchObject({ kind: 'direct', startX: 10, startY: 20 });
  });

  it('falls back to live role data when the single-drag scene index is stale', () => {
    const { refs, scene } = makeMultiDragRefs();
    refs.selectedIdsRef.current = ['a'];
    const filter = vi.spyOn(refs.roleRef.current.decorations, 'filter');

    beginDecorationDrag('a', { x: 10, y: 20 }, scene.disguiseRoot, refs);
    expect(filter).toHaveBeenCalledOnce();
    expect(refs.dragRef.current?.selectionIds).toEqual(['a']);
  });

  it('publishes multi-selection offsets and clears the preview on cancel without a commit', () => {
    const { refs, scene } = makeMultiDragRefs();
    const publish = vi.fn();
    refs.callbacksRef.current.onCollabDragPreview = publish;
    beginDecorationDrag('a', { x: 10, y: 20 }, scene.disguiseRoot, refs);
    updateDecorationDrag({ x: 15, y: 30 }, refs);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        dx: 5,
        dy: 10,
        items: [
          { id: 'a', x: 10, y: 20 },
          { id: 'c', x: -10, y: -20 }
        ]
      })
    );
    commitDecorationDrag(refs, true);
    expect(publish).toHaveBeenLastCalledWith(null);
    expect(refs.callbacksRef.current.onCommitDrag).not.toHaveBeenCalled();
    expect(scene.decoDisplays.get('a')?.container.position).toMatchObject({ x: 10, y: 20 });
  });

  it('keeps the selection mask at the drop position until role displays catch up', () => {
    const scene = {
      selectionDragController: new Container(),
      disguiseRoot: new Container()
    } as unknown as StageSceneState;
    scene.selectionDragController.position.set(24, 16);
    // A real filter would compile a shader in this DOM-free test.
    const filter = { enabled: true } as Filter;
    scene.selectionDragController.filters = [filter];

    const visual = new Container();
    visual.position.set(24, 16);
    const refs = makeRefs(scene, visual);
    const onCommitDrag = refs.callbacksRef.current.onCommitDrag;

    expect(commitDecorationDrag(refs)).toBe(true);

    expect(scene.selectionDragController.position).toMatchObject({ x: 24, y: 16 });
    expect(scene.selectionDragController.filters).toEqual([filter]);
    expect(onCommitDrag).toHaveBeenCalledWith(['deco-a'], 24, 16);
    expect(refs.dragRef.current).toBeNull();
  });

  it('keeps large preview center, fallback coordinates and commit order without moving original layers', () => {
    const { refs, scene } = makeMultiDragRefs();
    const decorations = Array.from({ length: LIVE_MULTI_DRAG_ITEM_LIMIT + 1 }, (_, index) =>
      makeDecorationLayer(index === 0 ? 'a' : `missing-${index}`, { x: 0, y: 0 })
    );
    // The visible 'a' uses actual Pixi origin (10, 20); all missing
    // decorations contribute their stored coordinates instead.
    refs.roleRef.current = makeRoleDocument({ decorations, positionRange: 100 });
    refs.selectedIdsRef.current = [...decorations].reverse().map(({ id }) => id);
    const selectedInRoleOrder = decorations.map(({ id }) => id);
    const root = scene.disguiseRoot;
    const startX = 10 / decorations.length;
    const startY = 20 / decorations.length;
    beginDecorationDrag('a', { x: 0, y: 0 }, root, refs);

    expect(refs.dragRef.current?.selectionIds).toEqual(selectedInRoleOrder);
    expect(refs.dragRef.current?.visual).toMatchObject({ kind: 'preview', startX, startY });
    expect(mocks.createLargeMultiDragPreview).toHaveBeenCalledExactlyOnceWith(10, 20);
    expect(scene.decoDisplays.get('a')!.container.position).toMatchObject({ x: 10, y: 20 });

    expect(updateDecorationDrag({ x: 9, y: -2 }, refs)).toBe(true);
    expect(scene.decoDisplays.get('a')!.container.position).toMatchObject({ x: 10, y: 20 });
    expect(commitDecorationDrag(refs)).toBe(true);
    const [ids, dx, dy] = vi.mocked(refs.callbacksRef.current.onCommitDrag).mock.calls[0];
    expect(ids).toEqual(selectedInRoleOrder);
    expect(dx).toBeCloseTo(9);
    expect(dy).toBeCloseTo(-2);
  });

  it('moves non-contiguous multi-selection in place without changing child order', () => {
    const { refs, scene, children } = makeMultiDragRefs();
    const root = scene.disguiseRoot;

    beginDecorationDrag('a', { x: 0, y: 0 }, root, refs);
    expect(refs.dragRef.current?.visual.kind).toBe('multi');
    expect(root.children).toEqual(children);

    expect(updateDecorationDrag({ x: 12, y: 8 }, refs)).toBe(true);
    expect(root.children).toEqual(children);
    expect(scene.decoDisplays.get('a')!.container.position).toMatchObject({ x: 22, y: 28 });
    expect(scene.decoDisplays.get('c')!.container.position).toMatchObject({ x: 2, y: -12 });
    expect(scene.decoDisplays.get('b')!.container.position).toMatchObject({ x: 0, y: 0 });
    expect(scene.selectionDragController.position).toMatchObject({ x: 12, y: 8 });
    expect(root.children.indexOf(scene.selectionDragController)).toBeGreaterThan(root.children.indexOf(scene.decoDisplays.get('a')!.container));

    expect(commitDecorationDrag(refs)).toBe(true);
    expect(root.children).toEqual(children);
    expect(refs.callbacksRef.current.onCommitDrag).toHaveBeenCalledWith(['a', 'c'], 12, 8);
  });
});

describe('reference image drag selection guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ignores a stage pointer for an image that was not selected in the layer list', () => {
    const refs = makeReferenceImageRefs('other-image');
    const root = refs.sceneRef.current!.disguiseRoot;

    beginReferenceImageDrag('ref-a', { x: 12, y: 8 }, root, refs);

    expect(refs.dragRef.current).toBeNull();
    expect(mocks.setDecorationInteractionEnabled).not.toHaveBeenCalled();
  });

  it('starts dragging only the image currently selected in the layer list', () => {
    const refs = makeReferenceImageRefs('ref-a');
    const root = refs.sceneRef.current!.disguiseRoot;

    beginReferenceImageDrag('ref-a', { x: 12, y: 8 }, root, refs);

    expect(refs.dragRef.current?.visual.kind).toBe('reference-image');
    expect(refs.dragRef.current?.visual).toMatchObject({ id: 'ref-a', startX: 12, startY: 8 });
  });

  it('preserves lockedReferenceImageIds and pinOutline state when committing a drag', () => {
    const { refs, scene } = makeMultiDragRefs();
    const lockedRefs = new Set(['ref-locked']);
    refs.lockedReferenceImageIdsRef = { current: lockedRefs };
    refs.pinOutlineRef = { current: { mode: 'edit', draft: EMPTY_PIN_OUTLINE_DRAFT } };
    beginDecorationDrag('a', { x: 0, y: 0 }, scene.disguiseRoot, refs);
    mocks.setDecorationInteractionEnabled.mockClear();

    commitDecorationDrag(refs);

    expect(mocks.setDecorationInteractionEnabled).toHaveBeenCalledWith(scene, false, lockedRefs);
  });

  it('restores start position and skips commit when cancelling a reference image drag', () => {
    const refs = makeReferenceImageRefs('ref-a');
    const onCommitReferenceImageDrag = vi.fn();
    refs.callbacksRef.current.onCommitReferenceImageDrag = onCommitReferenceImageDrag;
    const root = refs.sceneRef.current!.disguiseRoot;
    const container = refs.sceneRef.current!.referenceImageDisplays.get('ref-a')!.container;

    beginReferenceImageDrag('ref-a', { x: 12, y: 8 }, root, refs);
    updateDecorationDrag({ x: 30, y: 24 }, refs);
    expect(container.position).toMatchObject({ x: 30, y: 24 });

    expect(commitDecorationDrag(refs, true)).toBe(true);
    expect(container.position).toMatchObject({ x: 12, y: 8 });
    expect(onCommitReferenceImageDrag).not.toHaveBeenCalled();
  });

  it('re-enables decoration interaction when beginDecorationDrag cannot find a display record', () => {
    const { refs, scene } = makeMultiDragRefs();
    refs.selectedIdsRef.current = ['a'];
    scene.decoDisplays.delete('a');
    mocks.setDecorationInteractionEnabled.mockClear();

    beginDecorationDrag('a', { x: 0, y: 0 }, scene.disguiseRoot, refs);

    expect(refs.dragRef.current).toBeNull();
    expect(mocks.setDecorationInteractionEnabled).toHaveBeenLastCalledWith(scene, true, undefined);
  });

  it('keeps dragged display containers at the dropped position synchronously after commit until React syncs', () => {
    const { refs, scene } = makeMultiDragRefs();
    refs.selectedIdsRef.current = ['a'];
    const containerA = scene.decoDisplays.get('a')!.container;

    beginDecorationDrag('a', { x: 0, y: 0 }, scene.disguiseRoot, refs);
    updateDecorationDrag({ x: 10, y: 12 }, refs);
    expect(containerA.position).toMatchObject({ x: 20, y: 32 });

    commitDecorationDrag(refs);
    expect(containerA.position).toMatchObject({ x: 20, y: 32 });
  });

  it('survives mid-drag container destruction without throwing or freezing stage interaction', () => {
    const { refs, scene } = makeMultiDragRefs();
    refs.selectedIdsRef.current = ['a'];
    const containerA = scene.decoDisplays.get('a')!.container;
    const onCommitDrag = refs.callbacksRef.current.onCommitDrag;

    beginDecorationDrag('a', { x: 0, y: 0 }, scene.disguiseRoot, refs);
    updateDecorationDrag({ x: 5, y: 8 }, refs);
    containerA.destroy({ children: true });
    mocks.setDecorationInteractionEnabled.mockClear();

    expect(() => updateDecorationDrag({ x: 10, y: 12 }, refs)).not.toThrow();
    expect(() => commitDecorationDrag(refs)).not.toThrow();
    expect(onCommitDrag).toHaveBeenCalledWith(['a'], 10, 12);
    expect(mocks.setDecorationInteractionEnabled).toHaveBeenLastCalledWith(scene, true, undefined);
  });

  it('does not shift selectionDragController while dragging a reference image', () => {
    const refs = makeReferenceImageRefs('ref-a');
    const scene = refs.sceneRef.current!;
    scene.selectionDragController.position.set(100, 200);

    beginReferenceImageDrag('ref-a', { x: 12, y: 8 }, scene.disguiseRoot, refs);
    updateDecorationDrag({ x: 40, y: 50 }, refs);

    expect(scene.selectionDragController.position).toMatchObject({ x: 100, y: 200 });
    commitDecorationDrag(refs, true);
  });
});
