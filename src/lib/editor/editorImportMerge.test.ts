import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { colorBlockToRole } from '../../data/colorBlocks';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { insertDecorationBatchIntoRole, mergeImportedDecorationsIntoRole, remapImportedGroups, replaceDecorationGroupBatchIntoRole } from './editorImportMerge';
import { DEFAULT_INSERT_SETTINGS } from './editorInsertSettings';
import { applyRoleHistoryPatch, makeRoleHistoryEntry } from './editorRoleHistoryPatch';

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
    layerOrder: patch.layerOrder ?? [HEAD_LAYER_ID, ...decorations.map(item => item.id)],
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('editor import merge helpers', () => {
  it('copies imported decorations and remaps a single full-coverage group without double wrapping', () => {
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
    expect(result?.role.decorations.map(item => item.id)).toEqual(result?.copiedIds);
    expect(result?.role.groups).toHaveLength(1);
    expect(result?.role.groups[0].id).not.toBe('oldGroup');
    expect(result?.role.groups[0]).toMatchObject({
      name: 'oldGroup',
      visible: true,
      members: result?.copiedIds.map(id => ({ type: 'layer', id }))
    });
    expect(result?.collapsedGroupIds).toEqual([result?.role.groups[0].id]);
  });

  it('merges color blocks into one collapsed group per block without double wrapping', () => {
    let current = role();
    for (const label of ['third Black', 'third Blue']) {
      const presetRole = colorBlockToRole(
        {
          id: label,
          camp: 'third',
          name: `${label} Color Block`,
          label,
          color: '#000000',
          deco: [
            { c: 'deco-a', x: 0, y: 0, sx: 1, sy: 1, r: 0 },
            { c: 'deco-b', x: 1, y: 1, sx: 1, sy: 1, r: 0 }
          ]
        },
        current
      );
      const merged = mergeImportedDecorationsIntoRole(current, presetRole, DEFAULT_INSERT_SETTINGS);
      expect(merged?.collapsedGroupIds).toHaveLength(1);
      current = merged!.role;
    }

    expect(current.groups).toHaveLength(2);
    expect(current.groups.map(item => item.name)).toEqual(['third Black', 'third Blue']);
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
      members: result?.copiedIds.map(id => ({ type: 'layer', id }))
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
    expect(result?.role.groups.slice(1).map(item => item.name)).toEqual(['child', 'parent']);
  });

  it('falls back to the next group name and keeps a single imported deco ungrouped', () => {
    const existing = role({
      decorations: [layer('existing-layer'), layer('other-layer')],
      groups: [
        group('existing', [
          { type: 'layer', id: 'existing-layer' },
          { type: 'layer', id: 'other-layer' }
        ])
      ]
    });
    const named = mergeImportedDecorationsIntoRole(existing, role({ name: '   ', decorations: [layer('a'), layer('b')] }), DEFAULT_INSERT_SETTINGS);
    expect(named?.role.groups.find(item => item.name === 'Group 2')).toBeDefined();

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
      members: result?.copiedIds.map(id => ({ type: 'layer', id }))
    });
  });

  it('replaces an existing decoration group atomically while preserving HEAD position in layerOrder', () => {
    const initial = role({
      layerOrder: ['keep-top', 'old-1', HEAD_LAYER_ID, 'old-2', 'keep-bottom'],
      decorations: [layer('keep-top'), layer('old-1'), layer('old-2'), layer('keep-bottom')],
      groups: [
        group('outline-group', [
          { type: 'layer', id: 'old-1' },
          { type: 'layer', id: 'old-2' }
        ])
      ]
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
    expect(replaced?.role.groups[0].members).toEqual(replaced?.copiedIds.map(id => ({ type: 'layer', id })));
  });

  it('falls back to inserting a new group when replaceGroupId no longer exists', () => {
    const initial = role({ decorations: [layer('keep')] });
    const result = replaceDecorationGroupBatchIntoRole(initial, 'deleted-group', [layer('n1'), layer('n2')], 'Fresh Outline', DEFAULT_INSERT_SETTINGS);
    expect(result?.role.decorations).toHaveLength(3);
    expect(result?.role.groups).toHaveLength(1);
    expect(result?.role.groups[0].name).toBe('Fresh Outline');
  });
});

it('keeps order and duplicate handling when remapping old or cyclic raw group data', () => {
  const incoming = role({
    decorations: [layer('a'), layer('b'), layer('c'), layer('d')],
    groups: [
      group('first', [
        { type: 'layer', id: 'a' },
        { type: 'group', id: 'second' }
      ]),
      group('second', [
        { type: 'layer', id: 'b' },
        { type: 'group', id: 'first' },
        { type: 'layer', id: 'c' },
        { type: 'group', id: 'missing-group' },
        { type: 'layer', id: 'missing-layer' },
        { type: 'layer', id: 'b' }
      ]),
      group('third', [
        { type: 'layer', id: 'd' },
        { type: 'layer', id: 'b' },
        { type: 'layer', id: 'd' }
      ])
    ]
  });
  const ids = new Map([
    ['a', 'A'],
    ['b', 'B'],
    ['c', 'C'],
    ['d', 'D']
  ]);
  const [first, second, third] = remapImportedGroups(incoming, ids, source => source.id);

  expect(first.members).toEqual([
    { type: 'layer', id: 'A' },
    { type: 'group', id: second.id }
  ]);
  expect(second.members).toEqual([
    { type: 'layer', id: 'B' },
    { type: 'group', id: first.id },
    { type: 'layer', id: 'C' },
    { type: 'layer', id: 'B' }
  ]);
  expect(third.members).toEqual([
    { type: 'layer', id: 'D' },
    { type: 'layer', id: 'B' },
    { type: 'layer', id: 'D' }
  ]);
});

it('counts only mapped original descendant IDs, retaining alias mappings and dropping empty or missing entries', () => {
  const incoming = role({
    decorations: ['a', 'b', 'c', 'd', 'e'].map(layer),
    groups: [
      group('parent', [
        { type: 'group', id: 'child' },
        { type: 'layer', id: 'a' },
        { type: 'group', id: 'missing' }
      ]),
      group('child', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' },
        { type: 'layer', id: 'c' },
        { type: 'layer', id: 'd' },
        { type: 'layer', id: 'e' }
      ]),
      group('too-small', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'c' }
      ])
    ]
  });
  const ids = new Map([
    ['a', 'alias'],
    ['b', 'alias'],
    ['c', ''],
    ['e', '']
  ]);
  const result = remapImportedGroups(incoming, ids, g => g.id);
  expect(result.map(g => g.name)).toEqual(['parent', 'child']);
  expect(result[1].members).toEqual([
    { type: 'layer', id: 'alias' },
    { type: 'layer', id: 'alias' }
  ]);
  expect(result[0].members).toEqual([
    { type: 'group', id: result[1].id },
    { type: 'layer', id: 'alias' }
  ]);
});

it('uses last duplicate group ID for original descendant size without losing each original group record', () => {
  const incoming = role({
    decorations: ['a', 'b', 'c'].map(layer),
    groups: [
      { ...group('same', [{ type: 'layer', id: 'c' }]), name: 'First' },
      {
        ...group('same', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ]),
        name: 'Last'
      },
      group('outer', [{ type: 'group', id: 'same' }])
    ]
  });
  const remapped = remapImportedGroups(
    incoming,
    new Map([
      ['a', 'A'],
      ['b', 'B'],
      ['c', 'C']
    ]),
    g => g.id
  );
  expect(remapped.map(g => g.name)).toEqual(['First', 'Last', 'outer']);
  expect(remapped[0].id).toBe(remapped[1].id);
  expect(remapped[0].members).toEqual([{ type: 'layer', id: 'C' }]);
  expect(remapped[1].members).toEqual([
    { type: 'layer', id: 'A' },
    { type: 'layer', id: 'B' }
  ]);
  expect(remapped[2].members).toEqual([{ type: 'group', id: remapped[1].id }]);
});

it('counts distinct eligible layers in a cycle, even if one branch references a missing group', () => {
  const incoming = role({
    decorations: ['a', 'b', 'c'].map(layer),
    groups: [
      group('first', [
        { type: 'group', id: 'second' },
        { type: 'layer', id: 'a' }
      ]),
      group('second', [
        { type: 'group', id: 'first' },
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' },
        { type: 'group', id: 'missing' }
      ]),
      group('missing-only', [
        { type: 'group', id: 'missing' },
        { type: 'layer', id: 'c' }
      ])
    ]
  });
  const remapped = remapImportedGroups(
    incoming,
    new Map([
      ['a', 'A'],
      ['b', 'B']
    ]),
    g => g.id
  );
  expect(remapped.map(g => g.name)).toEqual(['first', 'second']);
  expect(remapped[1].members).toEqual([
    { type: 'group', id: remapped[0].id },
    { type: 'layer', id: 'A' },
    { type: 'layer', id: 'B' }
  ]);
  expect(remapImportedGroups(incoming, new Map([['a', 'A']]), g => g.id)).toEqual([]);
});

it.each([90, 250])('preserves deep imported topology, collapsed IDs and history (%i)', depth => {
  const decorations = Array.from({ length: 100 }, (_, i) => layer(`d${i}`));
  const incoming = role({
    name: 'Deep import',
    decorations,
    groups: Array.from({ length: depth }, (_, i) =>
      group(`g${i}`, i === depth - 1 ? decorations.map(d => ({ type: 'layer', id: d.id })) : [{ type: 'group', id: `g${i + 1}` }])
    )
  });
  const base = role({ decorations: [layer('base-a'), layer('base-b')] });
  const result = mergeImportedDecorationsIntoRole(base, incoming, DEFAULT_INSERT_SETTINGS, new Set(['g0', `g${depth - 1}`]));
  if (!result) throw new Error('Expected an import');
  expect(result.copiedIds).toHaveLength(100);
  expect(result.role.decorations).toHaveLength(102);
  expect(result.role.groups).toHaveLength(depth);
  const root = result.role.groups[0],
    leaf = result.role.groups.at(-1);
  expect(leaf?.members).toEqual(result.copiedIds.map(id => ({ type: 'layer', id })));
  expect(result.collapsedGroupIds).toEqual([root.id, leaf?.id]);
  const entry = makeRoleHistoryEntry(base, result.role, [], result.copiedIds);
  if (entry?.kind !== 'patch') throw new Error('Expected a history patch');
  const restored = applyRoleHistoryPatch(result.role, entry.patch, 'before');
  expect(restored).toEqual(base);
  expect(applyRoleHistoryPatch(restored, entry.patch, 'after')).toEqual(result.role);
});

it.each([1, 3])('preserves the parent and hidden state when regenerating %i nested layers', count => {
  const initial = role({
    decorations: [layer('keep-a'), layer('old-a'), layer('old-b'), layer('keep-b')].map(item => ({
      ...item,
      visible: false
    })),
    groups: [
      {
        ...group('parent', [
          { type: 'layer', id: 'keep-a' },
          { type: 'group', id: 'generated' },
          { type: 'layer', id: 'keep-b' }
        ]),
        visible: false
      },
      {
        ...group('generated', [
          { type: 'layer', id: 'old-a' },
          { type: 'layer', id: 'old-b' }
        ]),
        visible: false
      }
    ]
  });
  const result = replaceDecorationGroupBatchIntoRole(
    initial,
    'generated',
    Array.from({ length: count }, (_, i) => layer('new-' + i)),
    'Generated',
    DEFAULT_INSERT_SETTINGS
  )!;
  expect(result.role.groups.find(item => item.id === 'parent')?.members).toEqual([
    { type: 'layer', id: 'keep-a' },
    result.groupId ? { type: 'group', id: result.groupId } : { type: 'layer', id: result.copiedIds[0] },
    { type: 'layer', id: 'keep-b' }
  ]);
  expect(result.role.decorations.every(item => item.visible === false)).toBe(true);
  expect(initial.groups[0].members[1]).toEqual({
    type: 'group',
    id: 'generated'
  });
  if (result.groupId) expect(result.role.groups.find(item => item.id === result.groupId)?.visible).toBe(false);
});

it('keeps a hidden top-level replacement hidden, including a single output', () => {
  const initial = role({
    decorations: [
      { ...layer('old-a'), visible: false },
      { ...layer('old-b'), visible: false }
    ],
    groups: [
      {
        ...group('generated', [
          { type: 'layer', id: 'old-a' },
          { type: 'layer', id: 'old-b' }
        ]),
        visible: false
      }
    ]
  });
  const result = replaceDecorationGroupBatchIntoRole(initial, 'generated', [layer('new')], 'Generated', DEFAULT_INSERT_SETTINGS)!;
  expect(result.groupId).toBeNull();
  expect(result.role.decorations[0].visible).toBe(false);
});

it('expands positionRange when merging decorations outside the current disc range', () => {
  const base = role({
    positionRange: 60,
    decorations: [layer('base-a')]
  });
  const incoming = role({
    positionRange: 250,
    decorations: [{ ...layer('far-a'), x: 300, y: 0 }]
  });
  const result = mergeImportedDecorationsIntoRole(base, incoming, DEFAULT_INSERT_SETTINGS)!;
  expect(result.role.positionRange).toBeGreaterThanOrEqual(310);
});
