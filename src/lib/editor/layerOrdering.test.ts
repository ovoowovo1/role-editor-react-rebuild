import { describe, expect, it } from 'vitest';
import { GROUP_ROW_PREFIX, HEAD_ATOM, HEAD_LAYER_ID, HEAD_ROW_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { DEFAULT_INSERT_SETTINGS, getInsertVirtualIndex, insertDecorations, settingsForScope } from './editorInsertSettings';
import {
  atomToLayerId,
  atomsForRole,
  buildLayerOrder,
  deriveRoleFromAtoms,
  deriveRoleFromLayerOrder,
  layerIdsForRole,
  layerIdToAtom,
  normalizeLayerOrder,
  orderedLayerIds,
  rowIdToAtoms,
  syncDecorationsWithLayerOrder
} from './layerOrdering';

function layer(id: string): DecorationLayer {
  return {
    id,
    code: id,
    assetId: id,
    name: id,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    visible: true,
    opacity: 1
  };
}

function group(id: string, members: DecorationGroup['members']): DecorationGroup {
  return {
    id,
    name: id,
    members,
    visible: true
  };
}

function role(patch: Partial<RoleDocument> = {}): RoleDocument {
  const decorations = patch.decorations ?? [layer('a'), layer('b'), layer('c')];
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'x',
    gender: 'male',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 0, hand: 0, foot: 0, cape: 0 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: patch.layerOrder ?? ['a', HEAD_LAYER_ID, 'b', 'c'],
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('layer ordering and insert settings', () => {
  it('maps head atoms and normalizes layer orders', () => {
    expect(layerIdToAtom(HEAD_LAYER_ID)).toBe(HEAD_ATOM);
    expect(atomToLayerId(HEAD_ATOM)).toBe(HEAD_LAYER_ID);
    expect(buildLayerOrder([layer('a'), layer('b'), layer('c')], 99)).toEqual(['a', 'b', 'c', HEAD_LAYER_ID]);
    expect(buildLayerOrder([layer('a'), layer('b')], -5)).toEqual([HEAD_LAYER_ID, 'a', 'b']);
    expect(atomsForRole(role())).toEqual(['a', HEAD_ATOM, 'b', 'c']);
    expect(layerIdsForRole(role())).toEqual(['a', HEAD_LAYER_ID, 'b', 'c']);
    expect(orderedLayerIds(role(), ['c', HEAD_LAYER_ID, 'a'])).toEqual(['a', HEAD_LAYER_ID, 'c']);
  });

  it('repairs missing head, duplicate head, orphan IDs, missing decorations, and preserves duplicate decoration IDs', () => {
    const decos = [layer('a'), layer('b'), layer('c')];
    const canonical = ['a', HEAD_LAYER_ID, 'b', 'c'];
    expect(normalizeLayerOrder(canonical, decos)).toBe(canonical);

    expect(normalizeLayerOrder(['b', 'a'], decos)).toEqual(['b', 'a', 'c', HEAD_LAYER_ID]);
    expect(normalizeLayerOrder([HEAD_LAYER_ID, 'ghost', HEAD_LAYER_ID, 'c'], decos)).toEqual([HEAD_LAYER_ID, 'c', 'a', 'b']);
    expect(normalizeLayerOrder(undefined, decos)).toEqual(['a', 'b', 'c', HEAD_LAYER_ID]);

    const dupDecos = [layer('dup'), layer('x'), layer('dup')];
    expect(normalizeLayerOrder(['dup', HEAD_LAYER_ID, 'dup', 'x'], dupDecos)).toEqual(['dup', HEAD_LAYER_ID, 'dup', 'x']);
    expect(syncDecorationsWithLayerOrder(dupDecos, ['x', HEAD_LAYER_ID, 'dup', 'dup']).map(item => item.id)).toEqual(['x', 'dup', 'dup']);
  });

  it('returns a fresh copy from layerIdsForRole so callers reversing it do not mutate role.layerOrder', () => {
    const current = role();
    const reversed = layerIdsForRole(current).reverse();
    expect(reversed).toEqual(['c', 'b', HEAD_LAYER_ID, 'a']);
    expect(current.layerOrder).toEqual(['a', HEAD_LAYER_ID, 'b', 'c']);
  });

  it('resolves row ids into role atoms including grouped descendants', () => {
    const current = role({
      groups: [
        group('g1', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'c' }
        ])
      ]
    });

    expect(rowIdToAtoms(current, HEAD_ROW_ID)).toEqual([HEAD_ATOM]);
    expect(rowIdToAtoms(current, `${ITEM_ROW_PREFIX}b`)).toEqual(['b']);
    expect(rowIdToAtoms(current, `${GROUP_ROW_PREFIX}g1`)).toEqual(['a', 'c']);
  });

  it('derives decorations and layerOrder from atoms and layerOrder inputs', () => {
    const extra = new Map([['x', layer('x')]]);
    const nextFromAtoms = deriveRoleFromAtoms(role(), ['c', 'x', HEAD_ATOM, 'a'], extra);
    expect(nextFromAtoms.decorations.map(item => item.id)).toEqual(['c', 'x', 'a']);
    expect(nextFromAtoms.layerOrder).toEqual(['c', 'x', HEAD_LAYER_ID, 'a']);

    const nextFromOrder = deriveRoleFromLayerOrder(role(), ['b', HEAD_LAYER_ID, 'x', 'a'], extra);
    expect(nextFromOrder.decorations.map(item => item.id)).toEqual(['b', 'x', 'a']);
    expect(nextFromOrder.layerOrder).toEqual(['b', HEAD_LAYER_ID, 'x', 'a']);
  });

  it('computes virtual insert indexes and inserts decorations around head', () => {
    const current = role();

    expect(getInsertVirtualIndex(current, { ...DEFAULT_INSERT_SETTINGS, placement: 'top' })).toBe(0);
    expect(getInsertVirtualIndex(current, { ...DEFAULT_INSERT_SETTINGS, placement: 'bottom' })).toBe(4);
    expect(getInsertVirtualIndex(current, { ...DEFAULT_INSERT_SETTINGS, placement: 'after_index', index: '2' })).toBe(2);
    expect(getInsertVirtualIndex(current, { ...DEFAULT_INSERT_SETTINGS, placement: 'after_index', index: 'bad' })).toBe(4);
    expect(settingsForScope(DEFAULT_INSERT_SETTINGS, false).placement).toBe('bottom');

    const next = insertDecorations(current, [layer('x')], {
      ...DEFAULT_INSERT_SETTINGS,
      placement: 'after_index',
      index: '1'
    });
    expect(next.decorations.map(item => item.id)).toEqual(['a', 'x', 'b', 'c']);
    expect(next.layerOrder).toEqual(['a', 'x', HEAD_LAYER_ID, 'b', 'c']);
  });

  it('keeps sparse slots, duplicate resolution, and extra overrides during reconstruction', () => {
    const base = role({
      decorations: [layer('a'), layer('a'), layer('b')],
      layerOrder: ['a', 'a', 'b', HEAD_LAYER_ID]
    });
    const override = { ...layer('a'), x: 15 };
    const extras = new Map([['a', override]]);
    const atoms = ['unknown', 'a', 'b', HEAD_ATOM, HEAD_ATOM, 'a'];
    delete atoms[2];
    const rebuilt = deriveRoleFromAtoms(base, atoms, extras);
    expect(rebuilt.layerOrder).toEqual(['a', HEAD_LAYER_ID, 'a']);
    expect(rebuilt.decorations).toEqual([override, override]);
    expect(rebuilt.decorations[0]).toBe(override);
    expect(rebuilt.decorations[1]).toBe(override);
    expect(deriveRoleFromAtoms(base, ['unknown', 'a'], extras).layerOrder).toEqual(['a', HEAD_LAYER_ID]);
    expect(deriveRoleFromAtoms(base, ['a'], new Map()).decorations[0]).toBe(base.decorations[1]);
  });
});
