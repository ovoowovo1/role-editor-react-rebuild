import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { DEFAULT_INSERT_SETTINGS } from './editorInsertSettings';
import {
  insertDecorationBatchIntoRole,
  mergeImportedDecorationsIntoRole,
  remapImportedGroups,
  replaceDecorationGroupBatchIntoRole
} from './editorImportMerge';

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
  const decorations = patch.decorations ?? [];
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'x',
    gender: 'male',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 0, hand: 0, foot: 0, cape: 0 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: patch.layerOrder ?? [HEAD_LAYER_ID, ...decorations.map((item) => item.id)],
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('editor import merge helpers', () => {
  it('copies imported decorations and remaps imported groups', () => {
    const incoming = role({
      name: 'Imported Role',
      decorations: [layer('a'), layer('b')],
      groups: [
        group('oldGroup', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ]
    });

    const result = mergeImportedDecorationsIntoRole(role(), incoming, DEFAULT_INSERT_SETTINGS);

    expect(result?.copiedIds).toHaveLength(2);
    expect(result?.role.decorations.map((item) => item.id)).toEqual(result?.copiedIds);
    expect(result?.role.groups).toHaveLength(2);
    expect(result?.role.groups[0]).toMatchObject({
      name: 'Imported Role',
      visible: true,
      members: [{ type: 'group' }]
    });
    expect(result?.collapsedGroupIds).toContain(result?.role.groups[0].id);
    expect(result?.role.groups[1].id).not.toBe('oldGroup');
    expect(result?.role.groups[1].members).toEqual(result?.copiedIds.map((id) => ({ type: 'layer', id })));
  });

  it('wraps ungrouped imported decorations in a collapsed group', () => {
    const incoming = role({
      name: 'Imported Set',
      decorations: [layer('a'), layer('b'), layer('c')]
    });

    const result = mergeImportedDecorationsIntoRole(role(), incoming, DEFAULT_INSERT_SETTINGS);

    expect(result?.role.groups).toHaveLength(1);
    expect(result?.role.groups[0]).toMatchObject({
      name: 'Imported Set',
      members: result?.copiedIds.map((id) => ({ type: 'layer', id }))
    });
    expect(result?.collapsedGroupIds).toEqual([result?.role.groups[0].id]);
  });

  it('wraps nested and ungrouped imported content in source layer order', () => {
    const incoming = role({
      name: 'Nested Import',
      decorations: [layer('a'), layer('b'), layer('c'), layer('d')],
      groups: [
        group('child', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ]),
        group('parent', [
          { type: 'group', id: 'child' },
          { type: 'layer', id: 'c' }
        ])
      ]
    });

    const result = mergeImportedDecorationsIntoRole(role(), incoming, DEFAULT_INSERT_SETTINGS);
    const outer = result?.role.groups[0];

    expect(outer?.name).toBe('Nested Import');
    expect(result?.collapsedGroupIds).toEqual([outer?.id]);
    expect(outer?.members).toHaveLength(2);
    expect(outer?.members?.[0].type).toBe('group');
    expect(outer?.members?.[1]).toEqual({
      type: 'layer',
      id: result?.copiedIds[3]
    });
    expect(result?.role.groups).toHaveLength(3);
    expect(result?.role.groups.slice(1).map((item) => item.name)).toEqual(['child', 'parent']);
  });

  it('falls back to the next group name and keeps a single imported deco ungrouped', () => {
    const existing = role({
      decorations: [layer('existing-layer'), layer('other-layer')],
      groups: [group('existing', [{ type: 'layer', id: 'existing-layer' }, { type: 'layer', id: 'other-layer' }])]
    });
    const named = mergeImportedDecorationsIntoRole(
      existing,
      role({ name: '   ', decorations: [layer('a'), layer('b')] }),
      DEFAULT_INSERT_SETTINGS
    );
    expect(named?.role.groups.find((item) => item.name === 'Group 2')).toBeDefined();

    const single = mergeImportedDecorationsIntoRole(role(), role({ decorations: [layer('a')] }), DEFAULT_INSERT_SETTINGS);
    expect(single?.role.groups).toEqual([]);
  });

  it('does not mutate either role while merging', () => {
    const current = role({ decorations: [layer('current')] });
    const incoming = role({ name: 'Imported', decorations: [layer('a'), layer('b')] });
    const currentBefore = structuredClone(current);
    const incomingBefore = structuredClone(incoming);

    mergeImportedDecorationsIntoRole(current, incoming, DEFAULT_INSERT_SETTINGS);

    expect(current).toEqual(currentBefore);
    expect(incoming).toEqual(incomingBefore);
  });

  it('inserts a decoration batch and creates a group for multi-item batches', () => {
    const result = insertDecorationBatchIntoRole(role(), [layer('a'), layer('b')], 'Batch', DEFAULT_INSERT_SETTINGS);

    expect(result?.copiedIds).toHaveLength(2);
    expect(result?.groupId).toBeTruthy();
    expect(result?.role.groups[0]).toMatchObject({
      name: 'Batch',
      members: result?.copiedIds.map((id) => ({ type: 'layer', id }))
    });
  });

  it('replaces an existing decoration group atomically while preserving HEAD position in layerOrder', () => {
    const initial = role({
      layerOrder: ['keep-top', 'old-1', HEAD_LAYER_ID, 'old-2', 'keep-bottom'],
      decorations: [layer('keep-top'), layer('old-1'), layer('old-2'), layer('keep-bottom')],
      groups: [group('outline-group', [{ type: 'layer', id: 'old-1' }, { type: 'layer', id: 'old-2' }])]
    });

    const replaced = replaceDecorationGroupBatchIntoRole(
      initial,
      'outline-group',
      [layer('new-1'), layer('new-2'), layer('new-3')],
      'Pin Outline',
      DEFAULT_INSERT_SETTINGS
    );

    expect(replaced).not.toBeNull();
    expect(replaced?.copiedIds).toHaveLength(3);
    expect(replaced?.role.decorations).toHaveLength(5);
    expect(replaced?.role.decorations[0].id).toBe('keep-top');
    expect(replaced?.role.decorations[4].id).toBe('keep-bottom');
    expect(replaced?.role.layerOrder).toEqual(['keep-top', ...(replaced?.copiedIds ?? []), HEAD_LAYER_ID, 'keep-bottom']);
    expect(replaced?.role.groups).toHaveLength(1);
    expect(replaced?.role.groups[0].id).toBe(replaced?.groupId);
    expect(replaced?.role.groups[0].members).toEqual(replaced?.copiedIds.map((id) => ({ type: 'layer', id })));
  });

  it('falls back to inserting a new group when replaceGroupId no longer exists', () => {
    const initial = role({ decorations: [layer('keep')] });
    const result = replaceDecorationGroupBatchIntoRole(
      initial,
      'deleted-group',
      [layer('n1'), layer('n2')],
      'Fresh Outline',
      DEFAULT_INSERT_SETTINGS
    );
    expect(result?.role.decorations).toHaveLength(3);
    expect(result?.role.groups).toHaveLength(1);
    expect(result?.role.groups[0].name).toBe('Fresh Outline');
  });
});

it('keeps order and duplicate handling when remapping old or cyclic raw group data', () => {
  const incoming = role({
    decorations: [layer('a'), layer('b'), layer('c'), layer('d')],
    groups: [
      group('first', [{ type: 'layer', id: 'a' }, { type: 'group', id: 'second' }]),
      group('second', [
        { type: 'layer', id: 'b' }, { type: 'group', id: 'first' }, { type: 'layer', id: 'c' },
        { type: 'group', id: 'missing-group' }, { type: 'layer', id: 'missing-layer' },
        { type: 'layer', id: 'b' }
      ]),
      group('third', [
        { type: 'layer', id: 'd' }, { type: 'layer', id: 'b' }, { type: 'layer', id: 'd' }
      ])
    ]
  });
  const ids = new Map([['a', 'A'], ['b', 'B'], ['c', 'C'], ['d', 'D']]);
  const [first, second, third] = remapImportedGroups(incoming, ids, (source) => source.id);

  expect(first.members).toEqual([{ type: 'layer', id: 'A' }, { type: 'group', id: second.id }]);
  expect(second.members).toEqual([
    { type: 'layer', id: 'B' }, { type: 'group', id: first.id },
    { type: 'layer', id: 'C' }, { type: 'layer', id: 'B' }
  ]);
  expect(third.members).toEqual([
    { type: 'layer', id: 'D' }, { type: 'layer', id: 'B' }, { type: 'layer', id: 'D' }
  ]);
});
