import { describe, expect, it } from 'vitest';
import { GROUP_ROW_PREFIX, HEAD_LAYER_ID, HEAD_ROW_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { applyRoleHistoryPatch, makeRoleHistoryEntry } from './editorRoleHistoryPatch';
import {
  createGroupFromLayerSelection,
  groupContainsHeadLayer,
  hasGroupableSelectedLayerIds,
  nextGroupId,
  reorderIncludingHead,
  setGroupVisibilityIncludingHead,
  toggleHeadVisibility,
  toggleLayerSelection,
  ungroupIncludingHead
} from './headLayerMutations';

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
  const defaultOrder = [decorations[0]?.id, HEAD_LAYER_ID, ...decorations.slice(1).map(item => item.id)].filter((id): id is string => Boolean(id));
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'x',
    gender: 'male',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 0, hand: 0, foot: 0, cape: 0 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: patch.layerOrder ?? defaultOrder,
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('head layer mutations', () => {
  it('reorders the head layer among decoration rows', () => {
    const next = reorderIncludingHead(role(), HEAD_ROW_ID, `${ITEM_ROW_PREFIX}c`, [], { placement: 'after' });

    expect(next?.decorations.map(item => item.id)).toEqual(['a', 'b', 'c']);
    expect(next?.layerOrder).toEqual(['a', 'b', 'c', HEAD_LAYER_ID]);
  });

  it.each(['before', 'after'] as const)('moves a grouped item across HEAD and dissolves its undersized group (%s)', placement => {
    const current = role({
      groups: [
        group('g', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ]
    });
    const before = JSON.stringify(current);
    const next = reorderIncludingHead(current, `${ITEM_ROW_PREFIX}a`, HEAD_ROW_ID, [], { placement });
    expect(next?.layerOrder).toEqual(placement === 'before' ? ['a', HEAD_LAYER_ID, 'b', 'c'] : [HEAD_LAYER_ID, 'a', 'b', 'c']);
    expect(next?.groups).toEqual([]);
    expect(next?.decorations.map(d => d.id)).toEqual(['a', 'b', 'c']);
    expect(JSON.stringify(current)).toBe(before);
  });

  it.each([90, 250])('retains valid deeply nested groups and history when dragging one item across HEAD (%i)', depth => {
    const decorations = Array.from({ length: 100 }, (_, i) => layer(`d${i}`));
    const groups = Array.from({ length: depth }, (_, i) =>
      group(
        `g${i}`,
        i === depth - 1
          ? [
              { type: 'layer', id: 'd0' },
              { type: 'layer', id: 'd1' },
              { type: 'layer', id: HEAD_LAYER_ID },
              { type: 'layer', id: 'd2' }
            ]
          : [{ type: 'group', id: `g${i + 1}` }]
      )
    );
    const current = role({
      decorations,
      groups,
      layerOrder: ['d0', HEAD_LAYER_ID, ...decorations.slice(1).map(d => d.id)]
    });
    const next = reorderIncludingHead(current, `${ITEM_ROW_PREFIX}d0`, HEAD_ROW_ID, [], { placement: 'after' });
    if (!next) throw new Error('Expected a reorder');
    expect(next.layerOrder.slice(0, 3)).toEqual([HEAD_LAYER_ID, 'd0', 'd1']);
    expect(next.groups).toHaveLength(depth);
    expect(next.groups.at(-1)?.members).toEqual([
      { type: 'layer', id: 'd1' },
      { type: 'layer', id: HEAD_LAYER_ID },
      { type: 'layer', id: 'd2' }
    ]);
    const entry = makeRoleHistoryEntry(current, next, ['d0'], ['d0']);
    if (entry?.kind !== 'patch') throw new Error('Expected history patch');
    const undo = applyRoleHistoryPatch(next, entry.patch, 'before');
    expect(undo).toEqual(current);
    expect(applyRoleHistoryPatch(undo, entry.patch, 'after')).toEqual(next);
  });

  it('preserves unrelated groups when an ungrouped multi-selection crosses HEAD', () => {
    const current = role({
      decorations: ['a', 'b', 'c', 'd'].map(layer),
      groups: [
        group('g', [
          { type: 'layer', id: 'c' },
          { type: 'layer', id: 'd' }
        ])
      ]
    });
    const next = reorderIncludingHead(current, `${ITEM_ROW_PREFIX}a`, HEAD_ROW_ID, ['a', 'b'], { placement: 'after' });
    expect(next?.layerOrder).toEqual([HEAD_LAYER_ID, 'a', 'b', 'c', 'd']);
    expect(next?.groups).toEqual(current.groups);
  });

  it.each([false, true])('retains join semantics for an expanded or collapsed HEAD group (collapsed: %s)', collapsed => {
    const current = role({
      decorations: ['a', 'b', 'c', 'd'].map(layer),
      groups: [
        group('g', [
          { type: 'layer', id: HEAD_LAYER_ID },
          { type: 'layer', id: 'b' }
        ])
      ]
    });
    const next = reorderIncludingHead(current, `${ITEM_ROW_PREFIX}a`, HEAD_ROW_ID, [], {
      placement: 'after',
      intent: 'join-group',
      parentGroupId: 'g',
      collapsedGroupIds: new Set(collapsed ? ['g'] : [])
    });
    const members = next?.groups.find(g => g.id === 'g')?.members;
    expect(members?.some(m => m.type === 'layer' && m.id === 'a')).toBe(!collapsed);
    expect(members?.some(m => m.type === 'layer' && m.id === HEAD_LAYER_ID)).toBe(true);
  });

  it('creates a group from selected non-head layers', () => {
    const next = createGroupFromLayerSelection(role(), ['b', 'a']);

    expect(next?.groups).toHaveLength(1);
    expect(next?.groups[0].members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' }
    ]);
  });

  it('checks groupability from validated selection ids and group topology', () => {
    const groups = [
      group('first', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ]),
      group('second', [
        { type: 'layer', id: 'c' },
        { type: 'layer', id: 'd' }
      ]),
      group('third', [
        { type: 'layer', id: 'e' },
        { type: 'layer', id: 'f' },
        { type: 'layer', id: 'g' }
      ])
    ];

    expect(hasGroupableSelectedLayerIds(groups, ['a', 'b'], false)).toBe(false);
    expect(hasGroupableSelectedLayerIds(groups, ['e', 'f'], false)).toBe(true);
    expect(hasGroupableSelectedLayerIds(groups, ['e', 'f', 'g'], false)).toBe(false);
    expect(hasGroupableSelectedLayerIds(groups, ['a', 'c'], false)).toBe(false);
    expect(hasGroupableSelectedLayerIds(groups, ['e', 'f'], true)).toBe(false);
    expect(hasGroupableSelectedLayerIds(groups, ['a'], false)).toBe(false);
    expect(hasGroupableSelectedLayerIds(groups, ['e', 'e'], false)).toBe(false);
  });

  it('keeps grouping eligibility tied to the selected layers after presentation and topology changes', () => {
    const selected = ['a', 'b'];
    const first = group('first', [
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'e' }
    ]);
    const other = group('other', [
      { type: 'layer', id: 'c' },
      { type: 'layer', id: 'd' }
    ]);
    expect(hasGroupableSelectedLayerIds([{ ...first, name: 'Remote rename', visible: false }, other], selected, false)).toBe(true);

    const claim = { ...other, members: [...other.members, { type: 'layer' as const, id: 'b' }] };
    // Last valid direct claim wins, even for a malformed snapshot with duplicates.
    expect(hasGroupableSelectedLayerIds([first, claim], selected, false)).toBe(false);
    expect(hasGroupableSelectedLayerIds([claim, first], selected, false)).toBe(true);
    expect(hasGroupableSelectedLayerIds([first, other], selected, false)).toBe(true);
  });

  it('allows grouping a proper subset of layers with the same nested direct parent', () => {
    const groups = [
      group('parent', [
        { type: 'group', id: 'child' },
        { type: 'layer', id: 'c' }
      ]),
      group('child', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' },
        { type: 'layer', id: 'd' }
      ])
    ];

    expect(hasGroupableSelectedLayerIds(groups, ['a', 'b'], false)).toBe(true);
    expect(hasGroupableSelectedLayerIds(groups, ['a', 'b', 'd'], false)).toBe(false);
    expect(hasGroupableSelectedLayerIds(groups, ['a', 'c'], false)).toBe(false);
  });

  it('rejects creating a redundant 1:1 child group covering every member of its parent', () => {
    const current = role({
      decorations: [layer('a'), layer('b')],
      groups: [
        group('only', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ]
    });

    expect(createGroupFromLayerSelection(current, ['a', 'b'])).toBeNull();
  });

  it('allows grouping all direct layers of a parent when the parent also contains a child group', () => {
    const groups = [
      group('parent', [
        { type: 'group', id: 'child' },
        { type: 'layer', id: 'c' },
        { type: 'layer', id: 'd' }
      ]),
      group('child', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ])
    ];

    expect(hasGroupableSelectedLayerIds(groups, ['c', 'd'], false)).toBe(true);
  });

  it('creates a nested group while preserving the parent member order', () => {
    const current = role({
      decorations: [layer('a'), layer('b'), layer('c'), layer('d')],
      groups: [
        group('parent', [{ type: 'group', id: 'child' }]),
        group('child', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' },
          { type: 'layer', id: 'd' }
        ])
      ]
    });

    const next = createGroupFromLayerSelection(current, ['c', 'b']);
    const child = next?.groups.find(item => item.id === 'child');
    const nested = next?.groups.find(item => item.id !== 'parent' && item.id !== 'child');

    expect(nested?.members).toEqual([
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'c' }
    ]);
    expect(child?.members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'group', id: nested?.id },
      { type: 'layer', id: 'd' }
    ]);
  });

  it.each([5_000, 10_000])('handles a large validated selection of %i layers', count => {
    const selectedIds = Array.from({ length: count }, (_, index) => `layer-${index}`);

    expect(hasGroupableSelectedLayerIds([], selectedIds, false)).toBe(true);
  });

  it('still rejects invalid ids when creating a group', () => {
    expect(createGroupFromLayerSelection(role(), ['a', 'missing'])).toBeNull();
  });

  it('updates group and head visibility together', () => {
    const current = role({
      groups: [
        group('withHead', [
          { type: 'layer', id: HEAD_LAYER_ID },
          { type: 'layer', id: 'a' }
        ])
      ]
    });

    const next = setGroupVisibilityIncludingHead(current, 'withHead', false);

    expect(next.headLayer.visible).toBe(false);
    expect(next.decorations[0].visible).toBe(false);
    expect(next.groups[0].visible).toBe(false);
    expect(groupContainsHeadLayer(next, 'withHead')).toBe(true);
  });

  it('ungroups head-containing groups and restores visibility', () => {
    const current = role({
      headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: false, opacity: 1 },
      decorations: [layer('a'), layer('b')],
      groups: [
        group('withHead', [
          { type: 'layer', id: HEAD_LAYER_ID },
          { type: 'layer', id: 'a' }
        ])
      ]
    });

    const next = ungroupIncludingHead(current, 'withHead');

    expect(next.groups).toEqual([]);
    expect(next.headLayer.visible).toBe(true);
    expect(next.decorations[0].visible).toBe(true);
  });

  it.each([false, true])('reuses unchanged HEAD and decoration records when ungrouping nested members (hidden: %s)', hidden => {
    const current = role({
      headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: !hidden, opacity: 1 },
      decorations: [{ ...layer('a'), visible: !hidden }, layer('b'), { ...layer('c'), visible: false }],
      groups: [
        group('parent', [
          { type: 'group', id: 'child' },
          { type: 'layer', id: 'b' }
        ]),
        group('child', [
          { type: 'layer', id: HEAD_LAYER_ID },
          { type: 'layer', id: 'a' }
        ])
      ]
    });
    const serialized = JSON.stringify(current);
    const next = ungroupIncludingHead(current, 'child');

    expect(JSON.stringify(current)).toBe(serialized);
    expect(next.groups.map(group => group.id)).toEqual(['parent']);
    expect(next.groups[0].members).toEqual([
      { type: 'layer', id: HEAD_LAYER_ID },
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' }
    ]);
    expect(next.headLayer.visible).toBe(true);
    expect(next.decorations[0].visible).toBe(true);
    expect(next.decorations[1]).toBe(current.decorations[1]);
    expect(next.decorations[2]).toBe(current.decorations[2]);
    expect(next.decorations[2].visible).toBe(false);
    if (hidden) {
      expect(next.headLayer).not.toBe(current.headLayer);
      expect(next.decorations[0]).not.toBe(current.decorations[0]);
    } else {
      expect(next.headLayer).toBe(current.headLayer);
      expect(next.decorations).toBe(current.decorations);
    }
  });

  it('toggles head and additive layer selection', () => {
    expect(toggleHeadVisibility(role()).headLayer.visible).toBe(false);
    expect(toggleLayerSelection(['a'], ['a', 'b'], true)).toEqual(['a', 'b']);
    expect(toggleLayerSelection(['a', 'b'], ['a', 'b'], true)).toEqual([]);
    expect(toggleLayerSelection(['a'], [`${GROUP_ROW_PREFIX}x`], false)).toEqual([`${GROUP_ROW_PREFIX}x`]);
  });
});

it('creates a short opaque URL-safe group identifier', () => {
  expect(nextGroupId()).toMatch(/^g-[A-Za-z0-9_-]{12}$/);
});
