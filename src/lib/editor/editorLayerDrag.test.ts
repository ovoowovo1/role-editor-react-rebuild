import { describe, expect, it } from 'vitest';
import { GROUP_ROW_PREFIX, HEAD_LAYER_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { reorderBaseEditorLayers, reorderBaseEditorLayersImmutable } from './editorLayerDrag';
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

function group(id: string, members: DecorationGroup['members'], patch: Partial<DecorationGroup> = {}): DecorationGroup {
  return {
    id,
    name: id,
    members,
    visible: true,
    ...patch
  };
}

function role(patch: Partial<RoleDocument> = {}): RoleDocument {
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'x',
    gender: 'male',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 0, hand: 0, foot: 0, cape: 0 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: ['a', 'b', 'c', 'd', HEAD_LAYER_ID],
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations: [layer('a'), layer('b'), layer('c'), layer('d')],
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('editor layer drag', () => {
  it('moves a selected ungrouped block before or after a target item', () => {
    const unchanged = reorderBaseEditorLayersImmutable(role(), `${ITEM_ROW_PREFIX}b`, `${ITEM_ROW_PREFIX}d`, ['b', 'c'], { placement: 'before' });

    expect(unchanged).toBeNull();

    const after = reorderBaseEditorLayersImmutable(role(), `${ITEM_ROW_PREFIX}b`, `${ITEM_ROW_PREFIX}d`, ['b', 'c'], {
      placement: 'after'
    });

    expect(after?.decorations.map(item => item.id)).toEqual(['a', 'd', 'b', 'c']);
    expect(after?.layerOrder).toEqual(['a', 'd', 'b', 'c', HEAD_LAYER_ID]);
  });

  it('keeps HEAD anchored when dragging non-HEAD layers past HEAD', () => {
    const current = role({
      layerOrder: ['a', HEAD_LAYER_ID, 'b', 'c', 'd']
    });
    const next = reorderBaseEditorLayersImmutable(current, `${ITEM_ROW_PREFIX}a`, `${ITEM_ROW_PREFIX}b`, ['a'], {
      placement: 'after'
    });
    expect(next?.layerOrder).toEqual([HEAD_LAYER_ID, 'b', 'a', 'c', 'd']);
    expect(next?.decorations.map(item => item.id)).toEqual(['b', 'a', 'c', 'd']);
  });

  it('joins an ungrouped item into a target group', () => {
    const current = role({
      groups: [
        group('g1', [
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' }
        ])
      ]
    });

    const next = reorderBaseEditorLayersImmutable(current, `${ITEM_ROW_PREFIX}a`, `${ITEM_ROW_PREFIX}b`, ['a'], {
      intent: 'join-group',
      placement: 'before'
    });

    expect(next?.groups[0].members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'c' }
    ]);
  });

  it('joins only ungrouped selected items in layer order, retaining nested claims', () => {
    const current = role({
      decorations: ['a', 'b', 'c', 'd', 'e', 'f'].map(layer),
      layerOrder: ['a', 'b', 'c', 'd', 'e', 'f', HEAD_LAYER_ID],
      groups: [
        group('parent', [{ type: 'group', id: 'child' }]),
        group('child', [
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' }
        ]),
        group('target', [
          { type: 'layer', id: 'd' },
          { type: 'layer', id: 'e' }
        ])
      ]
    });
    const serialized = JSON.stringify(current);
    const next = reorderBaseEditorLayersImmutable(current, `${ITEM_ROW_PREFIX}a`, `${GROUP_ROW_PREFIX}target`, ['f', 'b', 'a', 'd', 'a'], {
      intent: 'join-group'
    });
    if (!next) throw new Error('Expected join');
    expect(next.groups.find(g => g.id === 'target')?.members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'f' },
      { type: 'layer', id: 'd' },
      { type: 'layer', id: 'e' }
    ]);
    expect(next.groups.find(g => g.id === 'child')?.members).toEqual(current.groups[1].members);
    expect(JSON.stringify(current)).toBe(serialized);
    const history = makeRoleHistoryEntry(current, next, ['a', 'f'], ['a', 'f']);
    if (history?.kind !== 'patch') throw new Error('Expected patch');
    const restored = applyRoleHistoryPatch(next, history.patch, 'before');
    expect(restored).toEqual(current);
    expect(applyRoleHistoryPatch(restored, history.patch, 'after')).toEqual(next);
  });

  it('retains last-ID lookup semantics when collecting grouped selection claims in a legacy duplicate graph', () => {
    const current = role({
      decorations: ['a', 'b', 'c', 'd', 'e', 'f'].map(layer),
      layerOrder: ['a', 'b', 'c', 'd', 'e', 'f', HEAD_LAYER_ID],
      groups: [
        group('dup', [{ type: 'layer', id: 'b' }]),
        group('dup', [
          { type: 'layer', id: 'c' },
          { type: 'layer', id: 'e' }
        ]),
        group('target', [
          { type: 'layer', id: 'd' },
          { type: 'layer', id: 'f' }
        ])
      ]
    });
    reorderBaseEditorLayers(current, `${ITEM_ROW_PREFIX}a`, `${GROUP_ROW_PREFIX}target`, ['a', 'b', 'c'], {
      intent: 'join-group'
    });
    expect(current.groups.find(g => g.id === 'target')?.members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'd' },
      { type: 'layer', id: 'f' }
    ]);
    expect(current.groups[0].members).toEqual([]);
    expect(current.groups[1].members).toEqual([
      { type: 'layer', id: 'c' },
      { type: 'layer', id: 'e' }
    ]);
  });

  it('excludes direct layer members even in cyclic and dangling legacy groups', () => {
    const current = role({
      decorations: ['a', 'b', 'c', 'd', 'e', 'f'].map(layer),
      layerOrder: ['a', 'b', 'c', 'd', 'e', 'f', HEAD_LAYER_ID],
      groups: [
        group('cycle1', [
          { type: 'group', id: 'cycle2' },
          { type: 'layer', id: 'b' }
        ]),
        group('cycle2', [
          { type: 'group', id: 'cycle1' },
          { type: 'group', id: 'missing' },
          { type: 'layer', id: 'c' },
          null
        ] as unknown as DecorationGroup['members']),
        group('target', [
          { type: 'layer', id: 'd' },
          { type: 'layer', id: 'f' }
        ])
      ]
    });
    reorderBaseEditorLayers(current, `${ITEM_ROW_PREFIX}a`, `${GROUP_ROW_PREFIX}target`, ['e', 'a', 'b', 'c'], {
      intent: 'join-group'
    });
    expect(current.groups.find(g => g.id === 'target')?.members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'e' },
      { type: 'layer', id: 'd' },
      { type: 'layer', id: 'f' }
    ]);
  });

  it.each([false, true])('preserves grouped single-move and collapsed-target behavior (%s)', collapsed => {
    const current = role({
      decorations: ['a', 'b', 'c', 'd', 'e', 'f'].map(layer),
      layerOrder: ['a', 'b', 'c', 'd', 'e', 'f', HEAD_LAYER_ID],
      groups: [
        group('source', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' }
        ]),
        group('target', [
          { type: 'layer', id: 'd' },
          { type: 'layer', id: 'e' }
        ])
      ]
    });
    const next = reorderBaseEditorLayersImmutable(current, `${ITEM_ROW_PREFIX}a`, `${GROUP_ROW_PREFIX}target`, ['a', 'f'], {
      intent: 'join-group',
      placement: 'after',
      collapsedGroupIds: new Set(collapsed ? ['target'] : [])
    });
    const members = next?.groups.find(g => g.id === 'target')?.members;
    expect(members?.some(m => m.id === 'a')).toBe(!collapsed);
    expect(members?.some(m => m.id === 'f')).toBe(false);
    expect(next?.groups.find(g => g.id === 'source')?.members).toEqual([
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'c' }
    ]);
  });

  it('inserts before the nested anchor group and retains HEAD order', () => {
    const current = role({
      decorations: ['a', 'b', 'c', 'd', 'e', 'f'].map(layer),
      layerOrder: [HEAD_LAYER_ID, 'a', 'b', 'c', 'd', 'e', 'f'],
      groups: [
        group('parent', [
          { type: 'group', id: 'child' },
          { type: 'layer', id: 'e' }
        ]),
        group('child', [
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' }
        ])
      ]
    });
    const next = reorderBaseEditorLayersImmutable(current, `${ITEM_ROW_PREFIX}a`, `${GROUP_ROW_PREFIX}child`, ['a', 'f'], {
      intent: 'join-group',
      parentGroupId: 'parent',
      anchorGroupId: 'child',
      placement: 'before'
    });
    expect(next?.groups.find(g => g.id === 'parent')?.members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'f' },
      { type: 'group', id: 'child' },
      { type: 'layer', id: 'e' }
    ]);
    expect(next?.layerOrder[0]).toBe(HEAD_LAYER_ID);
  });

  it('joins a large selection without changing unrelated groups or losing layer identities', () => {
    const decorations = Array.from({ length: 5000 }, (_, i) => layer(`d${i}`));
    const groups = Array.from({ length: 1000 }, (_, i) =>
      group(`g${i}`, [
        { type: 'layer', id: `d${i * 2}` },
        { type: 'layer', id: `d${i * 2 + 1}` }
      ])
    );
    const current = role({ decorations, groups, layerOrder: [...decorations.map(l => l.id), HEAD_LAYER_ID] });
    const selected = Array.from({ length: 100 }, (_, i) => `d${4900 + i}`);
    const next = reorderBaseEditorLayersImmutable(current, `${ITEM_ROW_PREFIX}d4900`, `${GROUP_ROW_PREFIX}g0`, [...selected, 'd2'], { intent: 'join-group' });
    expect(next?.groups[0].members).toEqual([...selected.map(id => ({ type: 'layer', id })), ...groups[0].members]);
    expect(next?.groups.slice(1)).toEqual(groups.slice(1));
    expect(next?.decorations).toHaveLength(5000);
    expect(next?.decorations.find(l => l.id === 'd4900')).toBe(decorations[4900]);
    expect(next?.layerOrder.at(-1)).toBe(HEAD_LAYER_ID);
  });

  it('moves a group header without flattening its members', () => {
    const current = role({
      groups: [
        group('g1', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ]),
        group('g2', [
          { type: 'layer', id: 'c' },
          { type: 'layer', id: 'd' }
        ])
      ]
    });

    const next = reorderBaseEditorLayersImmutable(current, `${GROUP_ROW_PREFIX}g1`, `${GROUP_ROW_PREFIX}g2`, [], {
      placement: 'after'
    });

    expect(next?.decorations.map(item => item.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(next?.groups.map(item => item.members)).toEqual([
      [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ],
      [
        { type: 'layer', id: 'c' },
        { type: 'layer', id: 'd' }
      ]
    ]);
  });

  it('returns null for no-op drag targets', () => {
    expect(reorderBaseEditorLayersImmutable(role(), `${ITEM_ROW_PREFIX}a`, `${ITEM_ROW_PREFIX}a`, [], {})).toBeNull();
  });
});
