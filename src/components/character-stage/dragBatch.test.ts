import { beginStaticDragCache, releaseDragBatch } from './dragBatch';
import { Container, Rectangle } from 'pixi.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import type { RemotePeerPresence } from '../../types/collab';
import { syncRemoteDrags } from './remoteDrag';
import type { StageSceneState } from './types';

function setup(count = 128) {
  const root = new Container();
  const group = new Container();
  const visuals = new Map<string, { visual: Container }>();
  const layers = Array.from({ length: count }, (_, i) => makeDecorationLayer(String(i), { x: i, y: 1 }));
  const role = makeRoleDocument({ decorations: layers });
  const decoDisplays = new Map(layers.map(layer => {
    const container = root.addChild(new Container());
    const visual = group.addChild(new Container());
    visuals.set(layer.id, { visual });
    return [layer.id, { container }];
  }));
  const scene = {
    disguiseRoot: root,
    decoDisplays,
    peerGlowLayer: {
      groups: new Map([['1:0', { root: group, visuals }]]),
      byId: new Map([...visuals].map(([id, entry]) => [id, [entry.visual]]))
    },
    failedTextures: new Set(),
    decorationsById: new Map(layers.map(layer => [layer.id, layer])),
    displaySync: { decorations: layers, pending: new Set() }
  } as unknown as StageSceneState;
  const items = layers.map(({id, x, y}) => ({id, x, y}));
  const peer = (clientId: number, dx: number, dragOrder: number): RemotePeerPresence => ({
    clientId, name: String(clientId), color: '#ff0000', cursor: null, selectedIds: [],
    dragPreview: { items, dx, dy: 0, dragId: '1' }, dragOrder
  });
  return { root, group, scene, role, peer };
}

describe('remote drag rendering', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('moves a consecutive run as one unit even with spectators and restores its exact order', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const { root, group, scene, role, peer } = setup();
    root.addChildAt(new Container(), 0);
    root.addChild(group);
    const order = [...root.children];
    const observer = { ...peer(2, 0, 1), dragPreview: null };
    syncRemoteDrags(scene, role, [peer(1, 2, 1), observer], null);
    const positions = scene.remoteDragPositions;
    syncRemoteDrags(scene, role, [peer(1, 9, 2), observer], null, true);
    expect(scene.dragBatch).toBeDefined();
    expect(root.children).toHaveLength(3);
    expect(scene.remoteDragPositions).toBe(positions);
    expect(root.toLocal({ x: 0, y: 0 }, order[1]).x).toBe(9);
    expect(root.toLocal({ x: 0, y: 0 }, group.children[0]).x).toBe(9);
    syncRemoteDrags(scene, role, [observer], null);
    expect(scene.dragBatch).toBeUndefined();
    expect(root.children.every((child, i) => child === order[i])).toBe(true);
    expect(root.children).toHaveLength(order.length);
    expect(order[1].x).toBe(0);
    expect(group.position.x).toBe(0);
  });

  it('never batches across an intervening head or image', () => {
    const { root, scene, role, peer } = setup();
    const other = root.addChildAt(new Container(), 64);
    syncRemoteDrags(scene, role, [peer(1, 1, 1)], null);
    syncRemoteDrags(scene, role, [peer(1, 3, 2)], null, true);
    expect(scene.dragBatch).toBeUndefined();
    expect(root.children[64]).toBe(other);
    expect(root.children[0].x).toBe(3);
  });

  it('keeps stationary decorations ungrouped by default and supports the benchmark variant', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    vi.spyOn(Container.prototype, 'getLocalBounds').mockReturnValue(new Rectangle(0, 0, 20, 20));
    const { root, scene, role, peer } = setup(1000);
    const head = root.addChildAt(new Container(), 500);
    const original = [...root.children];
    const a = peer(1, 3, 1);
    a.dragPreview = { ...a.dragPreview!, items: a.dragPreview!.items.slice(0, 1) };
    syncRemoteDrags(scene, role, [a], null);
    const next = { ...a, dragOrder: 2, dragPreview: { ...a.dragPreview, dx: 5 } };
    syncRemoteDrags(scene, role, [next], null, true);
    expect(scene.dragBatch).toBeUndefined();
    expect(root.children).toEqual(original);
    scene.dragBatch = beginStaticDragCache(scene, next.dragPreview);
    expect(scene.dragBatch?.moving).toBe(false);
    expect(root.children).toHaveLength(4);
    expect(root.children[2]).toBe(head);
    expect(root.children[0].x).toBe(5);
    releaseDragBatch(scene);
    syncRemoteDrags(scene, role, [], null);
    expect(root.children).toEqual(original);
    expect(root.children[0].x).toBe(0);
  });

  it('keeps the same points while ownership changes between two active peers', () => {
    const { root, scene, role, peer } = setup(1);
    const a = peer(1, 6, 1), b = peer(2, -2, 2);
    syncRemoteDrags(scene, role, [a, b], null);
    const point = scene.remoteDragPositions?.get('0');
    expect(root.children[0].x).toBe(-2);
    syncRemoteDrags(scene, role, [peer(1, 7, 3), b], null, true);
    expect(scene.remoteDragPositions?.get('0')).toBe(point);
    expect(root.children[0].x).toBe(7);
    syncRemoteDrags(scene, role, [b], null);
    expect(root.children[0].x).toBe(-2);
  });
});
