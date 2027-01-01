import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import {
  createGroupTreeIndex,
  descendantLayerIdsForGroup,
  descendantLayerIdsFromIndex,
  directParentGroup,
  directParentGroupId,
  groupById,
  isGroupDescendant,
  membersForGroup,
  normalizeGroupsForRole,
  removeMembersFromAllGroups
} from './groupTree';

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

function role(groups: DecorationGroup[]): RoleDocument {
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'x',
    gender: 'male',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 0, hand: 0, foot: 0, cape: 0 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: ['a', HEAD_LAYER_ID, 'b', 'c'],
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations: [layer('a'), layer('b'), layer('c')],
    groups,
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
}

describe('group tree utils', () => {
  it('collects descendant layer ids through nested groups', () => {
    const groups = [
      group('child', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ]),
      group('parent', [
        { type: 'group', id: 'child' },
        { type: 'layer', id: 'c' }
      ])
    ];

    expect(descendantLayerIdsForGroup(groups, 'parent')).toEqual(['a', 'b', 'c']);
    expect(isGroupDescendant(groups, 'parent', 'child')).toBe(true);
    expect(isGroupDescendant(groups, 'child', 'parent')).toBe(false);

    const index = createGroupTreeIndex(groups);
    expect(index.topLevelGroupIds).toEqual(new Set(['parent']));
    expect(index.descendantLayerIds('parent')).toBe(index.descendantLayerIds('parent'));
    expect(index.descendantLayerIds('parent')).toEqual(['a', 'b', 'c']);
  });

  it('keeps cycle-safe descendant order when the reusable index cannot cache the graph', () => {
    const groups = [
      group('a', [
        { type: 'group', id: 'b' },
        { type: 'layer', id: 'a-layer' }
      ]),
      group('b', [
        { type: 'group', id: 'a' },
        { type: 'layer', id: 'b-layer' }
      ])
    ];

    const index = createGroupTreeIndex(groups);
    expect(index.descendantLayerIds('a')).toEqual(['b-layer', 'a-layer']);
    expect(index.descendantLayerIds('b')).toEqual(['a-layer', 'b-layer']);
  });

  it('does not parse unrelated group members for a single descendant lookup', () => {
    let unrelatedMemberReads = 0;
    const target = group('target', [{ type: 'layer', id: 'target-layer' }]);
    const unrelated = group('unrelated', [{ type: 'layer', id: 'unrelated-layer' }]);
    Object.defineProperty(unrelated, 'members', {
      configurable: true,
      get() {
        unrelatedMemberReads += 1;
        return [{ type: 'layer', id: 'unrelated-layer' }];
      }
    });

    expect(descendantLayerIdsForGroup([target, unrelated], 'target')).toEqual(['target-layer']);
    expect(unrelatedMemberReads).toBe(0);
  });

  it('normalizes invalid, duplicate, and cyclic group members away', () => {
    const groups = [
      group('valid', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' },
        { type: 'layer', id: 'missing' },
        { type: 'layer', id: 'a' }
      ]),
      group('tooSmall', [{ type: 'layer', id: 'c' }]),
      group('cycleA', [
        { type: 'group', id: 'cycleB' },
        { type: 'layer', id: 'c' }
      ]),
      group('cycleB', [
        { type: 'group', id: 'cycleA' },
        { type: 'layer', id: HEAD_LAYER_ID }
      ])
    ];

    const normalized = normalizeGroupsForRole(role(groups));

    expect(normalized.map(item => item.id)).toEqual(['valid']);
    expect(normalized[0].members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' }
    ]);
  });

  it('preserves mixed child/HEAD layer order and repeated child references without aliasing input', () => {
    const child = group('child', [
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'a' }
    ]);
    const parent = group('parent', [
      { type: 'layer', id: 'c' },
      { type: 'group', id: 'child' },
      { type: 'layer', id: HEAD_LAYER_ID },
      { type: 'group', id: 'child' },
      { type: 'layer', id: 'c' }
    ]);
    const [nextParent, nextChild] = normalizeGroupsForRole(role([parent, child]));

    expect(nextParent.members).toEqual(parent.members.slice(0, 4));
    expect(nextChild.members).toEqual([
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'a' }
    ]);
    expect(nextParent.members).not.toBe(parent.members);
    expect(nextParent.members[0]).not.toBe(parent.members[0]);
    expect(nextParent.members[1]).not.toBe(nextParent.members[3]);
    nextParent.members[0].id = 'changed';
    expect(parent.members[0].id).toBe('c');
  });

  it('keeps a descendant overlap when the parent direct layer was accepted first', () => {
    const child = group('child', [
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' }
    ]);
    const parent = group('parent', [
      { type: 'layer', id: 'a' },
      { type: 'group', id: 'child' }
    ]);
    const [parentFirst] = normalizeGroupsForRole(role([parent, child]));
    expect(parentFirst.members).toEqual(parent.members);

    const [, childFirstParent] = normalizeGroupsForRole(role([child, parent]));
    expect(childFirstParent.members).toEqual([{ type: 'group', id: 'child' }]);
  });

  it('removes bulk membership by both type and ID without mutating input groups', () => {
    const groups = [
      group('child', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: HEAD_LAYER_ID }
      ]),
      group('parent', [
        { type: 'group', id: 'child' },
        { type: 'layer', id: 'child' },
        { type: 'layer', id: 'b' }
      ]),
      group('kept', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ])
    ];
    const next = removeMembersFromAllGroups(
      groups,
      [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'child' },
        { type: 'group', id: 'missing' }
      ],
      new Set(['kept'])
    );
    expect(next[0].members).toEqual([{ type: 'layer', id: HEAD_LAYER_ID }]);
    expect(next[1].members).toEqual([
      { type: 'group', id: 'child' },
      { type: 'layer', id: 'b' }
    ]);
    expect(next[2].members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' }
    ]);
    expect(groups[0].members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: HEAD_LAYER_ID }
    ]);
  });
});

it('does not walk all decoration IDs for a document with no groups', () => {
  const emptyGroups = role([]);
  Object.defineProperty(emptyGroups, 'decorations', {
    get() {
      throw new Error('No decoration lookup is needed.');
    }
  });
  const first = normalizeGroupsForRole(emptyGroups);
  expect(first).toEqual([]);
  expect(normalizeGroupsForRole(emptyGroups)).not.toBe(first);
});

it.each([1, 2])('propagates the minimum-size rule through 90 nested groups (%i leaves)', count => {
  const leafIds = ['a', HEAD_LAYER_ID].slice(0, count);
  const chain = Array.from({ length: 90 }, (_, i) =>
    group(`g-${i}`, i === 89 ? leafIds.map(id => ({ type: 'layer' as const, id })) : [{ type: 'group', id: `g-${i + 1}` }])
  );
  expect(normalizeGroupsForRole(role(chain))).toEqual(count === 2 ? chain : []);
});

it('returns fresh sanitized member objects without losing valid duplicates or type distinctions', () => {
  const raw = [
    null,
    {},
    { type: 'layer', id: 12 },
    { type: 'group', id: '' },
    { type: 'other', id: 'x' },
    { type: 'layer', id: 'same', extra: true },
    { type: 'group', id: 'same' },
    { type: 'layer', id: 'same' }
  ];
  raw.length = 10; // Sparse array holes must be ignored too.
  const original = group('g', raw as unknown as DecorationGroup['members']);
  const expected = [
    { type: 'layer', id: 'same' },
    { type: 'group', id: 'same' },
    { type: 'layer', id: 'same' }
  ];
  const first = membersForGroup(original);
  const second = membersForGroup(original);
  expect(first).toEqual(expected);
  expect(second).toEqual(expected);
  expect(first).not.toBe(second);
  expect(first[0]).not.toBe(second[0]);
  expect(first[0]).not.toBe(original.members[5]);
  first[0].id = 'changed';
  expect(second).toEqual(expected);
  expect(original.members[5].id).toBe('same');
  expect(membersForGroup({ ...original, members: null as unknown as DecorationGroup['members'] })).toEqual([]);
});

it('keeps first parent and first group identity with duplicate IDs and malformed members', () => {
  const first = group('same-id', [{ type: 'layer', id: 'other' }]);
  const match = group('same-id', [null, { type: 'layer', id: 'target' }, { type: 'group', id: 'child' }] as unknown as DecorationGroup['members']);
  const later = group('later', [
    { type: 'layer', id: 'target' },
    { type: 'group', id: 'target' }
  ]);
  const groups = [first, match, later];
  expect(directParentGroupId(groups, { type: 'layer', id: 'target' })).toBe('same-id');
  expect(directParentGroup(groups, { type: 'layer', id: 'target' })).toBe(first);
  expect(directParentGroup(groups, { type: 'group', id: 'target' })).toBe(later);
  expect(directParentGroupId(groups, { type: 'layer', id: '' })).toBeNull();
  expect(directParentGroupId(groups, { type: 'layer', id: 'missing' })).toBeNull();
  // @ts-expect-error Exercise an unsupported row type from untyped input.
  expect(directParentGroupId(groups, { type: 'other', id: 'target' })).toBeNull();
});

it.each([false, true])('bounded descendant results are the prefix of the full distinct traversal (cycle: %s)', cycle => {
  const groups = [
    group('root', [
      { type: 'layer', id: 'a' },
      { type: 'group', id: 'branch' },
      { type: 'group', id: 'other' },
      { type: 'layer', id: 'z' }
    ]),
    group('branch', [
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'c' },
      { type: 'group', id: 'missing' }
    ]),
    group('other', [
      { type: 'group', id: 'branch' },
      { type: 'layer', id: HEAD_LAYER_ID }
    ]),
    group('duplicate', [{ type: 'layer', id: 'stale' }]),
    group('duplicate', [null, { type: 'layer', id: 'a' }, { type: 'layer', id: 'b' }, { type: 'layer', id: 'z' }] as unknown as DecorationGroup['members'])
  ];
  if (cycle) groups[1].members.push({ type: 'group', id: 'root' });
  const full = createGroupTreeIndex(groups);
  for (const limit of [0, 1, 2, 3, 20]) {
    const bounded = createGroupTreeIndex(groups, limit);
    for (const id of ['root', 'branch', 'other', 'duplicate', 'missing']) {
      expect(bounded.descendantLayerIds(id)).toEqual(full.descendantLayerIds(id).slice(0, limit));
      expect(bounded.descendantLayerIds(id)).toEqual(full.descendantLayerIds(id).slice(0, limit));
    }
    expect(bounded.topLevelGroupIds).toEqual(full.topLevelGroupIds);
  }
});

it('retains a complete default result after bounded lookup in a deep shared graph', () => {
  const chain = Array.from({ length: 250 }, (_, i) =>
    group(
      `g${i}`,
      i === 249
        ? Array.from({ length: 1000 }, (_, j) => ({ type: 'layer' as const, id: `d${j}` }))
        : [
            { type: 'group', id: `g${i + 1}` },
            { type: 'layer', id: 'd0' }
          ]
    )
  );
  const bounded = createGroupTreeIndex(chain, 2);
  expect(bounded.descendantLayerIds('g0')).toEqual(['d0', 'd1']);
  for (let i = 249; i >= 0; i--) expect(bounded.descendantLayerIds(`g${i}`)).toEqual(['d0', 'd1']);
  const full = createGroupTreeIndex(chain);
  expect(full.descendantLayerIds('g0')).toEqual(Array.from({ length: 1000 }, (_, j) => `d${j}`));
});

it.each([false, true])('unions multiple original roots in first-visit order with shared groups and duplicate ids (cycle: %s)', cycle => {
  const groups = [
    group('root', [
      { type: 'layer', id: 'a' },
      { type: 'group', id: 'shared' },
      { type: 'layer', id: 'c' }
    ]),
    group('second', [
      { type: 'group', id: 'shared' },
      { type: 'layer', id: 'd' },
      { type: 'group', id: 'missing' }
    ]),
    group('shared', [{ type: 'layer', id: 'obsolete' }]),
    group('shared', [
      { type: 'layer', id: 'b' },
      { type: 'layer', id: 'a' },
      { type: 'layer', id: HEAD_LAYER_ID }
    ])
  ];
  if (cycle) groups[3].members.push({ type: 'group', id: 'second' });
  const byId = groupById(groups),
    roots = ['root', 'missing', 'second', 'shared', 'root'];
  const expected = [...new Set(roots.flatMap(id => descendantLayerIdsForGroup(groups, id)))];
  expect(descendantLayerIdsFromIndex(byId, roots)).toEqual(expected);
  expect(descendantLayerIdsFromIndex(byId, [])).toEqual([]);
  for (const id of roots) expect(descendantLayerIdsFromIndex(byId, id)).toEqual(descendantLayerIdsForGroup(groups, id));
});

it('keeps exact descendants and normalization for 10,000 nested groups without a call stack overflow', () => {
  const depth = 10_000;
  const id = (i: number) => `deep-${i}`;
  const groups = Array.from({ length: depth }, (_, i) =>
    group(
      id(i),
      i + 1 < depth
        ? [{ type: 'group', id: id(i + 1) }]
        : [
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'b' }
          ]
    )
  );
  expect(normalizeGroupsForRole(role(groups))).toEqual(groups);
  expect(descendantLayerIdsFromIndex(groupById(groups), id(0))).toEqual(['a', 'b']);
  expect(createGroupTreeIndex(groups, 2).descendantLayerIds(id(0))).toEqual(['a', 'b']);
  expect(isGroupDescendant(groups, id(0), id(depth - 1))).toBe(true);
  expect(isGroupDescendant(groups, id(depth - 1), id(0))).toBe(false);
  groups[depth - 1].members.push({ type: 'group', id: id(0) });
  expect(createGroupTreeIndex(groups).descendantLayerIds(id(0))).toEqual(['a', 'b']);
  expect(descendantLayerIdsFromIndex(groupById(groups), id(0))).toEqual(['a', 'b']);
  const normalized = normalizeGroupsForRole(role(groups));
  expect(normalized.length).toBeGreaterThan(0);
  expect(normalized.some(g => g.members.some(m => m.type === 'group' && m.id === id(0)))).toBe(false);
}, 20_000);
