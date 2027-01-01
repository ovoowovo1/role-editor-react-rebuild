import { positionPreview, syncRemoteDrags } from './remoteDrag';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Container, type Graphics, Sprite } from 'pixi.js';
import { editDecorationArray } from '../../lib/editor/decorationEdits';
import { hitTestDecorationAt } from './decorationHitIndex';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import type { StageSceneState } from './types';

const mocks = vi.hoisted(() => ({
  applyDecorationDisplayTransform: vi.fn(),
  createDisguiseEntryDisplay: vi.fn(),
  syncSelectionDragController: vi.fn(),
  syncHeadLayerSelection: vi.fn()
}));

vi.mock('./pixiVisuals', () => ({
  applyDecorationDisplayTransform: mocks.applyDecorationDisplayTransform,
  createDisguiseEntryDisplay: mocks.createDisguiseEntryDisplay
}));

vi.mock('./selectionControllerSync', () => ({
  hideHoverHighlight: vi.fn(),
  syncHeadLayerSelection: mocks.syncHeadLayerSelection,
  syncHoverHighlight: vi.fn(),
  syncSelectionDragController: mocks.syncSelectionDragController
}));

import {
  ensureDecorationHitIndex,
  setDecorationInteractionEnabled,
  isDecorationDisplaySyncCurrent,
  syncDecorationDisplayRecords,
  syncDisguiseChildOrder,
  syncSelectionControllerForIds
} from './sceneSync';

function makeScene(): StageSceneState {
  const disguiseRoot = new Container();
  const headLayerClip = new Container();
  const headLayerSelectionOverlay = new Container();
  const selectionDragController = new Container();
  const brushFillOverlay = new Container();
  disguiseRoot.addChild(headLayerClip, selectionDragController, brushFillOverlay, headLayerSelectionOverlay);
  return {
    disguiseRoot,
    headLayerClip,
    headLayerSelectionOverlay,
    selectionDragController,
    brushFillOverlay,
    failedTextures: new Set(),
    decoDisplays: new Map(),
    decorationsById: new Map(),
    decorationInteractionEnabled: true,
    lastDisguiseChildOrder: []
  } as unknown as StageSceneState;
}

describe('stage scene synchronization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createDisguiseEntryDisplay.mockImplementation(() => new Container());
  });

  it('repairs a preview released just before undo cancels the deferred commit', () => {
    const scene = makeScene();
    const layer = makeDecorationLayer('a', { x: 0, y: 0 });
    const role = makeRoleDocument({ decorations: [layer] });
    syncDecorationDisplayRecords(scene, role);
    const committed = { ...role, decorations: [{ ...layer, x: 21 }] };
    scene.remoteDragPositions = new Map([['a', { x: 21, y: 0 }]]);
    syncRemoteDrags(scene, committed, [], null);
    expect(scene.decoDisplays.get('a')?.container.x).toBe(21);
    mocks.applyDecorationDisplayTransform.mockClear();
    syncDecorationDisplayRecords(scene, role);
    expect(mocks.applyDecorationDisplayTransform).toHaveBeenCalledWith(scene.decoDisplays.get('a')?.container, layer);
  });

  it('reports stale display references while a role update is pending', () => {
    const scene = makeScene();
    const first = makeDecorationLayer('a');
    const role = makeRoleDocument({ decorations: [first] });
    syncDecorationDisplayRecords(scene, role);
    expect(isDecorationDisplaySyncCurrent(scene, role)).toBe(true);

    const next = makeRoleDocument({ decorations: [{ ...first, x: 24 }] });
    expect(isDecorationDisplaySyncCurrent(scene, next)).toBe(false);

    syncDecorationDisplayRecords(scene, next);
    expect(isDecorationDisplaySyncCurrent(scene, next)).toBe(true);
  });

  it('keeps the lookup and skips unchanged decoration reads and order lookups', () => {
    const scene = makeScene();
    const a = makeDecorationLayer('a');
    const b = makeDecorationLayer('b');
    const role = makeRoleDocument({ decorations: [a, b] });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role);
    const lookup = scene.decorationsById;
    const rotationRead = vi.fn(() => 0);
    Object.defineProperty(b, 'rotation', { get: rotationRead });
    const next = { ...role, decorations: [{ ...a, x: 15 }, b] };
    mocks.applyDecorationDisplayTransform.mockClear();
    syncDecorationDisplayRecords(scene, next);
    const displayLookup = vi.spyOn(scene.decoDisplays, 'get');
    syncDisguiseChildOrder(scene, next);
    expect(scene.decorationsById).toBe(lookup);
    expect(lookup.get('a')).toBe(next.decorations[0]);
    expect(rotationRead).not.toHaveBeenCalled();
    expect(displayLookup).not.toHaveBeenCalled();
    expect(mocks.applyDecorationDisplayTransform).toHaveBeenCalledOnce();
  });

  it('does no decoration lookups on selection-only updates and touches only changed visual records', () => {
    const scene = makeScene();
    const decorations = Array.from({ length: 500 }, (_, index) => makeDecorationLayer(`deco-${index}`));
    const role = makeRoleDocument({ decorations });
    const order = decorations.map(layer => layer.id).reverse();
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role, order);
    const displayLookup = vi.spyOn(scene.decoDisplays, 'get');
    const roleLookup = vi.spyOn(scene.decorationsById, 'get');
    const lookupSet = vi.spyOn(scene.decorationsById, 'set');

    expect(isDecorationDisplaySyncCurrent(scene, { ...role })).toBe(true);
    syncDecorationDisplayRecords(scene, role);
    expect(roleLookup).not.toHaveBeenCalled();
    expect(displayLookup).not.toHaveBeenCalled();

    const next = { ...role, decorations: [...role.decorations] };
    next.decorations[100] = { ...next.decorations[100], x: 100 };
    expect(isDecorationDisplaySyncCurrent(scene, next)).toBe(false);
    syncDecorationDisplayRecords(scene, next);
    syncDisguiseChildOrder(scene, next, order);
    expect(isDecorationDisplaySyncCurrent(scene, next)).toBe(true);
    expect(roleLookup).toHaveBeenCalledExactlyOnceWith('deco-100');
    expect(displayLookup).toHaveBeenCalledExactlyOnceWith('deco-100');
    expect(lookupSet).toHaveBeenCalledExactlyOnceWith('deco-100', next.decorations[100]);
  });

  it('moves warmed hit entries across grid cells without rebuilding, in both directions', () => {
    const scene = makeScene();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b', { x: 400 })] });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role);
    scene.decoDisplays.get('a')!.container.getLocalBounds = () => ({ x: -3, y: -3, width: 6, height: 6 }) as ReturnType<Container['getLocalBounds']>;
    const index = ensureDecorationHitIndex(scene, role);
    const next = {
      ...role,
      decorations: editDecorationArray(role.decorations, ['a'], layer => ({ ...layer, x: 127, y: -80 }))
    };
    syncDecorationDisplayRecords(scene, next);
    expect(ensureDecorationHitIndex(scene, next)).toBe(index);
    expect(index.entriesById.get('a')).toMatchObject({ tx: 127, ty: -80 });
    expect(hitTestDecorationAt(index, 127, -80)).toBe('a');
    expect(hitTestDecorationAt(index, 0, 0)).not.toBe('a');
    syncDecorationDisplayRecords(scene, role);
    expect(ensureDecorationHitIndex(scene, role)).toBe(index);
    expect(hitTestDecorationAt(index, 0, 0)).toBe('a');
  });

  it('coalesces consecutive committed translations before the next pick, keeping only final positions', () => {
    const scene = makeScene();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b', { x: 400 })] });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role);
    for (const display of scene.decoDisplays.values()) {
      display.container.getLocalBounds = () => ({ x: -3, y: -3, width: 6, height: 6 }) as ReturnType<Container['getLocalBounds']>;
    }
    const index = ensureDecorationHitIndex(scene, role);
    const first = {
      ...role,
      decorations: editDecorationArray(role.decorations, ['a'], layer => ({ ...layer, x: 128, y: -80 }))
    };
    syncDecorationDisplayRecords(scene, first);
    const second = {
      ...first,
      decorations: editDecorationArray(first.decorations, ['a', 'b'], layer => ({
        ...layer,
        x: layer.id === 'a' ? 0 : -140,
        y: layer.id === 'a' ? 0 : 100
      }))
    };
    syncDecorationDisplayRecords(scene, second);
    expect(ensureDecorationHitIndex(scene, second)).toBe(index);
    expect(hitTestDecorationAt(index, 128, -80)).toBeNull();
    expect(hitTestDecorationAt(index, 400, 0)).toBeNull();
    expect(hitTestDecorationAt(index, 0, 0)).toBe('a');
    expect(hitTestDecorationAt(index, -140, 100)).toBe('b');
  });

  it.each(['preview overwrite', 'combined cap', 'order change'] as const)('does not coalesce committed translations after a %s', mode => {
    const scene = makeScene();
    const decorations = Array.from({ length: 17 }, (_, i) => makeDecorationLayer(`item-${i}`));
    const role = makeRoleDocument({ decorations });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role);
    ensureDecorationHitIndex(scene, role);
    const firstIds = (mode === 'combined cap' ? decorations.slice(0, 16) : decorations.slice(0, 1)).map(d => d.id);
    const first = {
      ...role,
      decorations: editDecorationArray(decorations, firstIds, layer => ({ ...layer, x: 128 }))
    };
    syncDecorationDisplayRecords(scene, first);
    expect(scene.decorationHitIndex).not.toBeNull();
    if (mode === 'preview overwrite') positionPreview(scene, 'item-0', 128, 0);
    const second = {
      ...first,
      decorations: editDecorationArray(first.decorations, ['item-16'], layer => ({ ...layer, x: 400 })),
      layerOrder: mode === 'order change' ? [...first.layerOrder].reverse() : first.layerOrder
    };
    syncDecorationDisplayRecords(scene, second);
    expect(scene.decorationHitIndex).toBeNull();
  });

  it.each(['rotation', 'visibility', 'preview', 'active-drag', 'order', 'unsynchronized'] as const)('keeps a full hit-index rebuild for %s', mode => {
    const scene = makeScene();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')] });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role);
    const next = {
      ...role,
      decorations: editDecorationArray(role.decorations, ['a'], layer => ({
        ...layer,
        x: 80,
        rotation: mode === 'rotation' ? 30 : layer.rotation,
        visible: mode === 'visibility' ? false : layer.visible
      })),
      layerOrder: mode === 'order' ? [...role.layerOrder].reverse() : role.layerOrder
    };
    ensureDecorationHitIndex(scene, mode === 'unsynchronized' ? next : role);
    if (mode === 'preview') scene.remoteDragPositions = new Map([['a', { x: 3, y: 0 }]]);
    syncDecorationDisplayRecords(scene, next, mode === 'active-drag' ? new Set(['a']) : undefined);
    expect(scene.decorationHitIndex).toBeNull();
  });

  it('does not cache a missing visual and inserts it into explicit order when it becomes available', () => {
    const scene = makeScene();
    const deco = makeDecorationLayer('a');
    const role = makeRoleDocument({ decorations: [deco] });
    const order = ['a', '__head_layer__'];
    mocks.createDisguiseEntryDisplay.mockReturnValueOnce(null);
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role, order);
    expect(scene.decoDisplays.has('a')).toBe(false);

    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role, order);
    expect(scene.disguiseRoot.children[0]).toBe(scene.decoDisplays.get('a')!.container);
  });

  it('defers transforms for active drag items until the role reference catches up', () => {
    const scene = makeScene();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a')] });
    syncDecorationDisplayRecords(scene, role);
    const display = scene.decoDisplays.get('a')!.container;
    const next = { ...role, decorations: [{ ...role.decorations[0], x: 30 }] };
    mocks.applyDecorationDisplayTransform.mockClear();
    syncDecorationDisplayRecords(scene, next, new Set(['a']));
    expect(mocks.applyDecorationDisplayTransform).not.toHaveBeenCalled();
    syncDecorationDisplayRecords(scene, next);
    expect(mocks.applyDecorationDisplayTransform).toHaveBeenCalledWith(display, next.decorations[0]);
  });

  it('invalidates cached order for asset replacement, reorder and a fresh scene', () => {
    const scene = makeScene();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')] });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role);
    const oldDisplay = scene.decoDisplays.get('a')!.container;
    const replaced = {
      ...role,
      decorations: [{ ...role.decorations[0], assetId: 'replacement' }, role.decorations[1]]
    };
    syncDecorationDisplayRecords(scene, replaced);
    syncDisguiseChildOrder(scene, replaced);
    expect(oldDisplay.destroyed).toBe(true);
    expect(scene.disguiseRoot.children).toContain(scene.decoDisplays.get('a')!.container);
    const reordered = {
      ...replaced,
      decorations: [...replaced.decorations].reverse(),
      layerOrder: [HEAD_LAYER_ID, 'b', 'a']
    };
    syncDecorationDisplayRecords(scene, reordered);
    syncDisguiseChildOrder(scene, reordered);
    expect(scene.disguiseRoot.children.indexOf(scene.decoDisplays.get('a')!.container)).toBeLessThan(
      scene.disguiseRoot.children.indexOf(scene.decoDisplays.get('b')!.container)
    );
    const fresh = makeScene();
    syncDecorationDisplayRecords(fresh, reordered);
    syncDisguiseChildOrder(fresh, reordered);
    expect(fresh.decoDisplays.size).toBe(2);
    expect(fresh.disguiseRoot.children).toContain(fresh.decoDisplays.get('a')!.container);
  });

  it('uses the scene lookup for selection without rebuilding decoration displays', () => {
    const scene = makeScene();
    const a = makeDecorationLayer('a');
    const b = makeDecorationLayer('b');
    const role = makeRoleDocument({ decorations: [a, b] });

    syncDecorationDisplayRecords(scene, role);
    const firstA = scene.decoDisplays.get('a')!.container;
    const firstB = scene.decoDisplays.get('b')!.container;
    syncSelectionControllerForIds(scene, ['b', 'missing', 'a']);
    syncSelectionControllerForIds(scene, ['a']);

    expect(mocks.createDisguiseEntryDisplay).toHaveBeenCalledTimes(2);
    expect(scene.decoDisplays.get('a')!.container).toBe(firstA);
    expect(scene.decoDisplays.get('b')!.container).toBe(firstB);
    expect(mocks.syncSelectionDragController).toHaveBeenNthCalledWith(1, scene, [b, a], false);
    expect(mocks.syncSelectionDragController).toHaveBeenNthCalledWith(2, scene, [a], false);
  });

  it('forwards the always-on head glow state without changing decoration selection', () => {
    const scene = makeScene();
    const deco = makeDecorationLayer('a');
    const role = makeRoleDocument({ decorations: [deco] });
    syncDecorationDisplayRecords(scene, role);

    syncSelectionControllerForIds(scene, [], false, true);

    expect(mocks.syncHeadLayerSelection).toHaveBeenCalledWith(scene, [], true);
    expect(mocks.syncSelectionDragController).toHaveBeenCalledWith(scene, [], false);
  });

  it('updates transforms in place and only replaces changed display identities', () => {
    const scene = makeScene();
    const a = makeDecorationLayer('a', { assetId: 'asset-a' });
    const b = makeDecorationLayer('b', { assetId: 'asset-b' });
    syncDecorationDisplayRecords(scene, makeRoleDocument({ decorations: [a, b] }));
    const firstA = scene.decoDisplays.get('a')!.container;
    const firstB = scene.decoDisplays.get('b')!.container;
    const destroyA = vi.spyOn(firstA, 'destroy');
    const destroyB = vi.spyOn(firstB, 'destroy');

    syncDecorationDisplayRecords(scene, makeRoleDocument({ decorations: [{ ...a, x: 12 }, b] }));
    expect(scene.decoDisplays.get('a')!.container).toBe(firstA);
    expect(mocks.createDisguiseEntryDisplay).toHaveBeenCalledTimes(2);

    syncDecorationDisplayRecords(scene, makeRoleDocument({ decorations: [{ ...a, assetId: 'asset-a-next' }, b] }));
    expect(mocks.createDisguiseEntryDisplay).toHaveBeenCalledTimes(3);
    expect(destroyA).toHaveBeenCalledOnce();
    expect(destroyB).not.toHaveBeenCalled();
    expect(scene.decoDisplays.get('b')!.container).toBe(firstB);
  });

  it('tracks interaction flag without touching per-decoration eventMode', () => {
    const scene = makeScene();
    setDecorationInteractionEnabled(scene, false);
    syncDecorationDisplayRecords(scene, makeRoleDocument({ decorations: [makeDecorationLayer('a')] }));
    const first = scene.decoDisplays.get('a')!.container;
    expect(scene.decorationInteractionEnabled).toBe(false);
    expect(first.eventMode).toBe('none');

    setDecorationInteractionEnabled(scene, true);
    expect(scene.decorationInteractionEnabled).toBe(true);
    expect(first.eventMode).toBe('none');
  });

  it('keeps controller and brush overlays in child order when visibility changes', () => {
    const scene = makeScene();
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')],
      layerOrder: ['a', HEAD_LAYER_ID, 'b']
    });
    syncDecorationDisplayRecords(scene, role);
    const a = scene.decoDisplays.get('a')!.container;
    const b = scene.decoDisplays.get('b')!.container;
    const removeChildren = vi.spyOn(scene.disguiseRoot, 'removeChildren');

    syncDisguiseChildOrder(scene, role);
    expect(scene.disguiseRoot.children).toEqual([
      b,
      scene.headLayerClip,
      a,
      scene.selectionDragController,
      scene.brushFillOverlay,
      scene.headLayerSelectionOverlay
    ]);
    expect(removeChildren).toHaveBeenCalledOnce();

    scene.selectionDragController.visible = true;
    scene.brushFillOverlay.visible = true;
    syncDisguiseChildOrder(scene, role);
    expect(removeChildren).toHaveBeenCalledOnce();

    syncDisguiseChildOrder(scene, role);
    expect(scene.disguiseRoot.children).toEqual([
      b,
      scene.headLayerClip,
      a,
      scene.selectionDragController,
      scene.brushFillOverlay,
      scene.headLayerSelectionOverlay
    ]);
  });

  it('keeps original deco slots while selection overlays stay above them', () => {
    const scene = makeScene();
    const a = makeDecorationLayer('a');
    const b = makeDecorationLayer('b');
    const c = makeDecorationLayer('c');
    const role = makeRoleDocument({
      decorations: [a, b, c],
      layerOrder: ['a', HEAD_LAYER_ID, 'b', 'c']
    });
    syncDecorationDisplayRecords(scene, role);

    syncDisguiseChildOrder(scene, role);
    const originalChildren = [...scene.disguiseRoot.children];
    syncDisguiseChildOrder(scene, role);
    expect(scene.disguiseRoot.children).toEqual(originalChildren);

    syncDisguiseChildOrder(scene, role);
    expect(scene.disguiseRoot.children).toEqual([
      scene.decoDisplays.get('c')!.container,
      scene.decoDisplays.get('b')!.container,
      scene.headLayerClip,
      scene.decoDisplays.get('a')!.container,
      scene.selectionDragController,
      scene.brushFillOverlay,
      scene.headLayerSelectionOverlay
    ]);
    expect(scene.disguiseRoot.children.indexOf(scene.selectionDragController)).toBeGreaterThan(
      scene.disguiseRoot.children.indexOf(scene.decoDisplays.get('a')!.container)
    );
    expect(scene.disguiseRoot.children.indexOf(scene.headLayerSelectionOverlay)).toBe(scene.disguiseRoot.children.length - 1);
  });

  it('visits each decoration once for complete explicit or canonical order', () => {
    const scene = makeScene();
    const decorations = Array.from({ length: 500 }, (_, index) => makeDecorationLayer(`deco-${index}`));
    const role = makeRoleDocument({
      decorations,
      layerOrder: [...decorations.map(item => item.id), HEAD_LAYER_ID]
    });
    syncDecorationDisplayRecords(scene, role);
    const lookup = vi.spyOn(scene.decoDisplays, 'get');
    const explicit = [...role.decorations.map(({ id }) => id), '__head_layer__'];

    syncDisguiseChildOrder(scene, role, explicit);
    expect(lookup).toHaveBeenCalledTimes(500);
    expect(scene.disguiseRoot.children.slice(0, explicit.length)).toEqual([
      ...role.decorations.map(({ id }) => scene.decoDisplays.get(id)!.container),
      scene.headLayerClip
    ]);

    lookup.mockClear();
    syncDisguiseChildOrder(scene, role);
    expect(lookup).toHaveBeenCalledTimes(500);
    expect(scene.disguiseRoot.children[0]).toBe(scene.headLayerClip);
  });

  it('repairs incomplete explicit ordering with canonical layers and unlisted images', () => {
    const scene = makeScene();
    const role = makeRoleDocument({
      decorations: ['a', 'b', 'c'].map(id => makeDecorationLayer(id)),
      layerOrder: ['a', HEAD_LAYER_ID, 'b', 'c']
    });
    syncDecorationDisplayRecords(scene, role);
    const image = new Container();
    scene.referenceImageDisplays = new Map([['ref', { container: image, sprite: new Sprite(), displayKey: 'blob:ref' }]]);
    syncDisguiseChildOrder(scene, role, ['b', 'b', 'gone']);

    expect(scene.disguiseRoot.children).toEqual([
      scene.decoDisplays.get('b')!.container,
      scene.decoDisplays.get('c')!.container,
      scene.headLayerClip,
      scene.decoDisplays.get('a')!.container,
      image,
      scene.selectionDragController,
      scene.brushFillOverlay,
      scene.headLayerSelectionOverlay
    ]);
  });

  it('moves one reference image in either direction without detaching unaffected visuals', () => {
    const scene = makeScene();
    const role = makeRoleDocument({
      decorations: ['a', 'b', 'c', 'd'].map(id => makeDecorationLayer(id))
    });
    syncDecorationDisplayRecords(scene, role);
    const reference = new Container();
    scene.referenceImageDisplays = new Map([['ref', { container: reference, sprite: new Sprite(), displayKey: 'blob:ref' }]]);
    const head = '__head_layer__';
    const original = ['reference-image:ref', 'a', 'b', head, 'c', 'd'];
    syncDisguiseChildOrder(scene, role, original);
    const originalChildren = [...scene.disguiseRoot.children];
    const remove = vi.spyOn(scene.disguiseRoot, 'removeChildren');
    const add = vi.spyOn(scene.disguiseRoot, 'addChild');
    const move = vi.spyOn(scene.disguiseRoot, 'setChildIndex');
    const removed = vi.fn();
    reference.on('removed', removed);

    syncDisguiseChildOrder(scene, role, ['a', 'b', head, 'c', 'd', 'reference-image:ref']);
    expect(scene.disguiseRoot.children).toEqual([...originalChildren.slice(1, 6), reference, ...originalChildren.slice(6)]);
    expect(move).toHaveBeenNthCalledWith(1, reference, 5);

    syncDisguiseChildOrder(scene, role, original);
    expect(scene.disguiseRoot.children).toEqual(originalChildren);
    expect(move).toHaveBeenNthCalledWith(2, reference, 0);
    expect(remove).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
  });

  it('uses the full rebuild when a permutation needs multiple moves', () => {
    const scene = makeScene();
    const role = makeRoleDocument({
      decorations: ['a', 'b', 'c', 'd'].map(id => makeDecorationLayer(id))
    });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role, ['a', 'b', 'c', 'd']);
    const originalChildren = [...scene.disguiseRoot.children];
    const remove = vi.spyOn(scene.disguiseRoot, 'removeChildren');
    const move = vi.spyOn(scene.disguiseRoot, 'setChildIndex');

    syncDisguiseChildOrder(scene, role, ['d', 'c', 'b', 'a']);
    expect(scene.disguiseRoot.children).toEqual([...originalChildren.slice(0, 4).reverse(), ...originalChildren.slice(4)]);
    expect(remove).toHaveBeenCalledOnce();
    expect(move).not.toHaveBeenCalled();
  });

  it('keeps existing children until a deferred display sync refreshes different ids', () => {
    const scene = makeScene();
    const currentRole = makeRoleDocument({
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')],
      layerOrder: ['a', HEAD_LAYER_ID, 'b']
    });
    syncDecorationDisplayRecords(scene, currentRole);
    syncDisguiseChildOrder(scene, currentRole);
    const previousChildren = [...scene.disguiseRoot.children];
    const removeChildren = vi.spyOn(scene.disguiseRoot, 'removeChildren');

    const nextRole = makeRoleDocument({
      decorations: [makeDecorationLayer('c'), makeDecorationLayer('d')],
      layerOrder: ['c', HEAD_LAYER_ID, 'd']
    });
    syncDisguiseChildOrder(scene, nextRole);

    expect(scene.disguiseRoot.children).toEqual(previousChildren);
    expect(removeChildren).not.toHaveBeenCalled();

    syncDecorationDisplayRecords(scene, nextRole);
    syncDisguiseChildOrder(scene, nextRole);
    expect(scene.disguiseRoot.children).toEqual([
      scene.decoDisplays.get('d')!.container,
      scene.headLayerClip,
      scene.decoDisplays.get('c')!.container,
      scene.selectionDragController,
      scene.brushFillOverlay,
      scene.headLayerSelectionOverlay
    ]);
    expect(removeChildren).toHaveBeenCalledOnce();
  });

  it('places reference image displays at their canonical stack positions', () => {
    const scene = makeScene();
    scene.referenceImageDisplays = new Map();
    const a = makeDecorationLayer('a');
    const b = makeDecorationLayer('b');
    const role = makeRoleDocument({ decorations: [a, b], layerOrder: ['a', HEAD_LAYER_ID, 'b'] });
    syncDecorationDisplayRecords(scene, role);
    const image = new Container();
    scene.referenceImageDisplays.set('ref', {
      container: image,
      sprite: new Sprite(),
      displayKey: 'blob:ref'
    });
    syncDisguiseChildOrder(scene, role, ['b', 'reference-image:ref', '__head_layer__', 'a']);
    expect(scene.disguiseRoot.children).toEqual([
      scene.decoDisplays.get('b')!.container,
      image,
      scene.headLayerClip,
      scene.decoDisplays.get('a')!.container,
      scene.selectionDragController,
      scene.brushFillOverlay,
      scene.headLayerSelectionOverlay
    ]);
  });

  it('keeps marqueeSelectionGraphic attached above overlays when syncing disguise child order', () => {
    const scene = makeScene();
    // Only display order matters here. Graphics would initialize a DOM-backed texture.
    const marquee = new Container() as Graphics;
    scene.marqueeSelectionGraphic = marquee;
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a')] });
    syncDecorationDisplayRecords(scene, role);
    syncDisguiseChildOrder(scene, role);

    expect(scene.disguiseRoot.children).toContain(marquee);
    expect(scene.disguiseRoot.children.indexOf(marquee)).toBe(scene.disguiseRoot.children.indexOf(scene.headLayerSelectionOverlay) - 1);
  });

  it('updates reference image interactivity when lockedReferenceImageIds changes while enabled stays true', () => {
    const scene = makeScene();
    const refContainer = new Container();
    refContainer.eventMode = 'static';
    refContainer.cursor = 'pointer';
    scene.referenceImageDisplays = new Map([['ref-1', { container: refContainer, sprite: new Sprite(), displayKey: 'blob:1' }]]);

    setDecorationInteractionEnabled(scene, true, new Set(['ref-1']));
    expect(refContainer.eventMode).toBe('none');
    expect(refContainer.cursor).toBe('default');

    setDecorationInteractionEnabled(scene, true, new Set());
    expect(refContainer.eventMode).toBe('static');
    expect(refContainer.cursor).toBe('pointer');
  });
});
