import { Container } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import { editDecorationArray } from '../../lib/editor/decorationEdits';
import { makeDecorationLayer } from '../../test/roleFixtures';
import { alignPeerGlows, createPeerGlowLayer, syncPeerGlows } from './peerSelectionGlow';
import type { StageSceneState } from './types';

vi.mock('../../lib/stage/decoSelectionFilter', () => ({
  createDecoSelectionGlowFilter: (options: object) => ({ ...options, destroy: vi.fn() })
}));
vi.mock('./pixiVisuals', async importOriginal => ({
  ...(await importOriginal<typeof import('./pixiVisuals')>()),
  createDecorationVisual: () => new Container()
}));

const alice = { clientId: 1, name: 'Alice', color: '#f43f5e', selectedIds: ['a'], cursor: null };
const bob = { ...alice, clientId: 2, color: '#3b82f6', selectedIds: ['a', 'b'] };

function setup() {
  const layer = createPeerGlowLayer();
  const a = makeDecorationLayer('a', { scaleX: -2, scaleY: 1.5, rotation: 90 });
  const b = makeDecorationLayer('b');
  const scene = {
    peerGlowLayer: layer,
    decorationsById: new Map([
      ['a', a],
      ['b', b]
    ]),
    decoDisplays: new Map([['a', { container: new Container() }]])
  } as unknown as StageSceneState;
  return { scene, layer };
}

describe('peer selection glow', () => {
  it('orders overlap bands by client ID, preserves the local inner band and transforms', () => {
    const { scene, layer } = setup();
    syncPeerGlows(scene, [bob, alice], ['a']);
    expect(layer.root.eventMode).toBe('none');
    expect(layer.groups.get('1:1')?.filter).toMatchObject({ distance: 7, color: 0xf43f5e, knockout: true });
    expect(layer.groups.get('2:2')?.filter).toMatchObject({ distance: 10, color: 0x3b82f6 });
    expect(layer.groups.get('2:0')?.filter).toMatchObject({ distance: 4 });
    const visual = layer.groups.get('1:1')!.visuals.get('a')!.visual;
    expect(visual.scale).toMatchObject({ x: -2, y: 1.5 });
    expect(visual.rotation).toBeCloseTo(Math.PI / 2);
    scene.decoDisplays.get('a')!.container.position.set(5, -7);
    alignPeerGlows(scene);
    expect(visual.position).toMatchObject({ x: 5, y: -7 });
    syncPeerGlows(scene, [{ ...alice, color: '#123456' }, bob], ['a']);
    expect(layer.groups.get('1:1')!.visuals.get('a')!.visual).toBe(visual);
    expect(layer.groups.get('1:1')!.filter.color).toBe(0x123456);
    syncPeerGlows(scene, [], []);
    expect(visual.destroyed).toBe(true);
    expect(layer.root.children).toHaveLength(0);
  });

  it('drops hidden, deleted and deselected items without leaving stale filters', () => {
    const { scene, layer } = setup();
    syncPeerGlows(scene, [bob], []);
    const group = layer.groups.get('2:0')!;
    scene.decorationsById.delete('a');
    syncPeerGlows(scene, [bob], []);
    expect([...group.visuals.keys()]).toEqual(['b']);
    scene.decorationsById.get('b')!.visible = false;
    syncPeerGlows(scene, [bob], []);
    expect(group.filter.destroy).toHaveBeenCalledOnce();
    scene.decorationsById.get('b')!.visible = true;
    syncPeerGlows(scene, [bob], []);
    syncPeerGlows(scene, [{ ...bob, selectedIds: [] }], []);
    expect(layer.groups.size).toBe(0);
  });
});

it('refreshes an unchanged peer selection across point-edited visibility, alpha and asset changes', () => {
  const { scene, layer } = setup();
  let decorations = [...scene.decorationsById.values()];
  scene.displaySync = { decorations, pending: new Set() };
  const update = (patch: Partial<(typeof decorations)[number]>) => {
    decorations = editDecorationArray(decorations, ['a'], deco => ({ ...deco, ...patch }));
    scene.displaySync = { decorations, pending: new Set() };
    scene.decorationsById.set('a', decorations[0]);
    syncPeerGlows(scene, [bob], []);
  };
  update({ visible: false });
  expect(layer.byId.has('a')).toBe(false);
  update({ visible: true });
  expect(layer.byId.get('a')).toHaveLength(1);
  const first = layer.byId.get('a')?.[0];
  update({ x: 20 });
  expect(layer.byId.get('a')?.[0]).toBe(first);
  update({ opacity: 0 });
  expect(layer.byId.has('a')).toBe(false);
  update({ opacity: 100 });
  const second = layer.byId.get('a')?.[0];
  expect(second).toBeDefined();
  update({ assetId: 'changed-asset', code: 'changed-code' });
  expect(second?.destroyed).toBe(true);
  expect(layer.byId.get('a')?.[0]).not.toBe(second);
});
