import { expect, it, vi } from 'vitest';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../../test/roleFixtures';
import type { RoleDocument } from '../../../types/role';
import { roleWithToggledDecorationVisibility } from '../../editor/editorDecorationMutations';
import { applyBaseGroupVisibilityUpdate } from '../../editor/editorGroupMutations';
import { DEFAULT_INSERT_SETTINGS, getInsertVirtualIndex, type InsertDraftSettings, settingsForScope } from '../../editor/editorInsertSettings';
import { descendantLayerIdsForGroup } from '../../editor/groupTree';
import { layerIdsForRole } from '../../editor/layerOrdering';
import { rasterizeOptionToRgba } from '../decorationRaster';
import { backdropPixels, createBackdropSampler, decorationsBelow } from './backdrop';
import type { FillRequest, Grid } from './types';

vi.mock('../decorationRaster', () => ({ rasterizeOptionToRgba: vi.fn() }));

it('shares decoded sprites across tiles while keeping each premultiplied backdrop exact', async () => {
  const raster = vi.mocked(rasterizeOptionToRgba);
  raster.mockReset();
  raster.mockImplementation(option =>
    option.code === 'absent'
      ? null
      : {
          width: 2,
          height: 2,
          originX: -1,
          originY: -1,
          rgba: new Uint8Array([50, 0, 120, 255, 50, 0, 120, 255, 50, 0, 120, 255, 50, 0, 120, 255])
        }
  );
  const parts = [{ code: 'base' }, { code: 'absent' }] as unknown as FillRequest['parts'];
  const atlas = { width: 1, height: 1, rgba: new Uint8Array(4) };
  const request = {
    parts,
    atlas,
    underlay: [
      makeDecorationLayer('first', { code: 'base', x: 0, y: 0, opacity: 0.55 }),
      makeDecorationLayer('second', { code: 'base', x: 0.3, y: 0, rotation: 25, opacity: 0.9 }),
      makeDecorationLayer('missing', { code: 'absent', x: 0, y: 0 })
    ]
  };
  const g: Grid = { x: -2, y: -2, step: 0.5, width: 8, height: 8, total: 0, zone: new Uint8Array(64) };
  const other = { ...g, x: 10 };
  const samples = createBackdropSampler(request);
  const tick = vi.fn();
  const first = await samples(g, tick);
  const second = await samples(other, tick);
  expect(raster).toHaveBeenCalledTimes(2);
  expect(tick).toHaveBeenCalledTimes(4);
  expect(await samples(g, () => undefined)).toEqual(first);
  expect(first?.some(v => v > 0)).toBe(true);
  expect(second?.every(v => v === 0)).toBe(true);
  expect(await backdropPixels(request, g, () => undefined)).toEqual(first);
  expect(await backdropPixels({ ...request, underlay: [] }, g, () => undefined)).toBeUndefined();
});

/** Independent reference: the canvas reads individual layer visibility. */
function renderedDecorationsBelow(role: RoleDocument, settings: InsertDraftSettings, replace: string | null) {
  const groups = role.groups ?? [];
  const removed = new Set(replace ? descendantLayerIdsForGroup(groups, replace) : []);
  const order = layerIdsForRole(role);
  const first = order.findIndex(id => removed.has(id));
  const index =
    first >= 0 ? first : groups.some(group => group.id === replace) ? 0 : getInsertVirtualIndex(role, settingsForScope(settings, settings.scopes.mergeBatch));
  const below = new Set(order.slice(index));
  const byId = new Map(role.decorations.map(d => [d.id, d]));
  return order.flatMap(id => {
    const d = byId.get(id);
    return d && below.has(id) && !removed.has(id) && d.visible && d.opacity > 0 ? [d] : [];
  });
}

it.each([false, true])('samples individual visible layers even with overlapping hidden roots and duplicate IDs (cycle: %s)', cycle => {
  const role = makeRoleDocument({
    decorations: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(id => makeDecorationLayer(id, { visible: id !== 'g', opacity: id === 'h' ? 0 : 1 })),
    layerOrder: ['a', 'b', HEAD_LAYER_ID, 'c', 'd', 'e', 'f', 'g', 'h'],
    groups: [
      makeDecorationGroup('dup', { visible: false, members: [{ type: 'layer', id: 'a' }] }),
      makeDecorationGroup('dup', {
        members: [
          { type: 'layer', id: 'b' },
          { type: 'group', id: 'shared' }
        ]
      }),
      makeDecorationGroup('shared', {
        members: [
          { type: 'layer', id: 'c' },
          { type: 'layer', id: HEAD_LAYER_ID }
        ]
      }),
      makeDecorationGroup('hidden', {
        visible: false,
        members: [
          { type: 'group', id: 'shared' },
          { type: 'layer', id: 'd' },
          { type: 'group', id: 'missing' }
        ]
      }),
      makeDecorationGroup('replace', { members: [{ type: 'layer', id: 'e' }] })
    ]
  });
  if (cycle) role.groups[2].members.push({ type: 'group', id: 'hidden' });
  for (const replace of [null, 'replace', 'hidden', 'dup', 'missing']) {
    for (const placement of ['top', 'bottom', 'after_index'] as const) {
      const settings = { ...DEFAULT_INSERT_SETTINGS, placement, index: '2' };
      const expected = renderedDecorationsBelow(role, settings, replace);
      const actual = decorationsBelow(role, settings, replace);
      expect(actual).toEqual(expected);
      for (let i = 0; i < actual.length; i++) expect(actual[i]).toBe(expected[i]);
    }
  }
  expect(decorationsBelow(role, DEFAULT_INSERT_SETTINGS, null).map(d => d.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  expect(decorationsBelow(role, DEFAULT_INSERT_SETTINGS, 'replace').map(d => d.id)).toEqual(['f']);
});

it('keeps replacement and bottom-insertion semantics without any hidden groups', () => {
  const role = makeRoleDocument({
    decorations: ['a', 'b', 'c', 'd'].map(id => makeDecorationLayer(id)),
    layerOrder: ['a', HEAD_LAYER_ID, 'b', 'c', 'd'],
    groups: [
      makeDecorationGroup('g', {
        members: [
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' }
        ]
      })
    ]
  });
  expect(decorationsBelow(role, DEFAULT_INSERT_SETTINGS, null).map(d => d.id)).toEqual(['a', 'b', 'c', 'd']);
  expect(decorationsBelow(role, DEFAULT_INSERT_SETTINGS, 'g').map(d => d.id)).toEqual(['d']);
  expect(decorationsBelow(role, { ...DEFAULT_INSERT_SETTINGS, scopes: { ...DEFAULT_INSERT_SETTINGS.scopes, mergeBatch: false } }, null)).toEqual([]);
});

it('matches rendered premultiplied backdrop pixels when group and layer visibility differ', async () => {
  const raster = vi.mocked(rasterizeOptionToRgba);
  raster.mockReset();
  raster.mockImplementation(() => ({
    width: 2,
    height: 2,
    originX: -1,
    originY: -1,
    rgba: new Uint8Array([90, 20, 10, 255, 90, 20, 10, 255, 90, 20, 10, 255, 90, 20, 10, 255])
  }));
  const role = makeRoleDocument({
    decorations: ['a', 'b', 'c', 'd', 'e'].map(id => makeDecorationLayer(id, { code: 'base', opacity: 0.5 })),
    groups: [
      makeDecorationGroup('hidden', {
        visible: false,
        members: [
          { type: 'group', id: 'child' },
          { type: 'layer', id: 'b' }
        ]
      }),
      makeDecorationGroup('child', {
        members: [
          { type: 'layer', id: 'c' },
          { type: 'layer', id: 'd' }
        ]
      })
    ]
  });
  const grid: Grid = { x: -2, y: -2, step: 0.5, width: 8, height: 8, total: 0, zone: new Uint8Array(64) };
  const common = {
    parts: [{ code: 'base' }] as unknown as FillRequest['parts'],
    atlas: { width: 1, height: 1, rgba: new Uint8Array(4) }
  };
  const expected = await backdropPixels({ ...common, underlay: renderedDecorationsBelow(role, DEFAULT_INSERT_SETTINGS, null) }, grid, () => undefined);
  const after = await backdropPixels({ ...common, underlay: decorationsBelow(role, DEFAULT_INSERT_SETTINGS, null) }, grid, () => undefined);
  expect(after).toEqual(expected);
  expect(after?.some(value => value > 0)).toBe(true);
});

it('includes a layer explicitly shown after hiding its parent, and excludes replaced layers', async () => {
  const initial = makeRoleDocument({
    decorations: ['a', 'b', 'c'].map(id => makeDecorationLayer(id, { code: 'base', opacity: 0.5 })),
    groups: [
      makeDecorationGroup('group', {
        members: [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ]
      })
    ]
  });
  const hidden = applyBaseGroupVisibilityUpdate(initial, 'group', false);
  const shown = roleWithToggledDecorationVisibility(hidden, 'a');
  expect(shown.groups[0].visible).toBe(false);
  expect(shown.decorations.map(d => d.visible)).toEqual([true, false, true]);
  expect(decorationsBelow(shown, DEFAULT_INSERT_SETTINGS, null).map(d => d.id)).toEqual(['a', 'c']);
  expect(decorationsBelow(shown, DEFAULT_INSERT_SETTINGS, 'group').map(d => d.id)).toEqual(['c']);
  const rgba = new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
  vi.mocked(rasterizeOptionToRgba).mockImplementation(() => ({
    width: 2,
    height: 2,
    originX: -1,
    originY: -1,
    rgba
  }));
  const grid: Grid = {
    x: -0.5,
    y: -0.5,
    step: 1,
    width: 1,
    height: 1,
    total: 1,
    zone: Uint8Array.of(1)
  };
  const common = {
    parts: [{ code: 'base' }] as unknown as FillRequest['parts'],
    atlas: { width: 1, height: 1, rgba: new Uint8Array(4) }
  };
  const underlay = decorationsBelow(shown, DEFAULT_INSERT_SETTINGS, null);
  const actual = await backdropPixels({ ...common, underlay }, grid, () => undefined);
  expect(actual).toEqual(await backdropPixels({ ...common, underlay: [shown.decorations[0], shown.decorations[2]] }, grid, () => undefined));
  expect(actual?.[3]).toBeGreaterThan(127.5);
});

it('preserves duplicate-ID insertion-anchor semantics for malformed legacy input', () => {
  const role = makeRoleDocument({
    decorations: [makeDecorationLayer('dup', { opacity: 0.2 }), makeDecorationLayer('other'), makeDecorationLayer('dup', { opacity: 0.8 })],
    layerOrder: ['dup', HEAD_LAYER_ID, 'other', 'dup']
  });
  const settings = {
    ...DEFAULT_INSERT_SETTINGS,
    placement: 'after_index' as const,
    index: '2'
  };
  expect(decorationsBelow(role, settings, null)).toEqual(renderedDecorationsBelow(role, settings, null));
  expect(decorationsBelow(role, settings, null).map(d => d.opacity)).toEqual([0.8, 1, 0.8]);
});
