import { enablePlacementSlots, placements } from './rolePlacementSlots';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { roleWithUngrouped } from '../editor/editorGroupMutations';
import { createRoleUndoManager } from './roleUndo';
import { applyRoleDiffToYDoc, createRoleProjection, getRoleYRoots, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';

function group(id: string, layers: string, children = '') {
  return makeDecorationGroup(id, {
    members: [...[...layers].map(id => ({ type: 'layer' as const, id })), ...[...children].map(id => ({ type: 'group' as const, id }))]
  });
}

it.each([false, true])('ignores stale member removal after deletion (recreated: %s)', recreated => {
  const doc = new Y.Doc();
  replaceYDocFromRole(
    doc,
    makeRoleDocument({
      decorations: [...'abc'].map(id => makeDecorationLayer(id)),
      groups: [group('A', 'abc')]
    })
  );
  const before = yDocToRoleDocument(doc);
  const removed = {
    ...before,
    decorations: before.decorations.filter(d => d.id !== 'a'),
    layerOrder: before.layerOrder.filter(id => id !== 'a'),
    groups: [group('A', 'bc')]
  };
  applyRoleDiffToYDoc(doc, before, removed, 'remote');
  if (recreated) applyRoleDiffToYDoc(doc, removed, { ...before }, 'remote');
  const expected = yDocToRoleDocument(doc);
  const changed = applyRoleDiffToYDoc(doc, before, { ...before, groups: [group('A', 'bc')] });
  expect(yDocToRoleDocument(doc)).toEqual(expected);
  expect(changed).toBe(false);
  doc.destroy();
});

it('does not write another update for the same member reorder', () => {
  const doc = new Y.Doc();
  replaceYDocFromRole(
    doc,
    makeRoleDocument({
      decorations: [...'abc'].map(id => makeDecorationLayer(id)),
      groups: [group('A', 'abc')]
    })
  );
  const before = yDocToRoleDocument(doc);
  const sorted = { ...before, groups: [group('A', 'cab')] };
  expect(applyRoleDiffToYDoc(doc, before, sorted, 'remote')).toBe(true);
  const state = Y.encodeStateVector(doc);
  expect(applyRoleDiffToYDoc(doc, before, sorted)).toBe(false);
  expect(Y.encodeStateVector(doc)).toEqual(state);
  doc.destroy();
});

it('does not attach a newly inserted layer to a dangling membership from a deleted layer', () => {
  const doc = new Y.Doc();
  replaceYDocFromRole(
    doc,
    makeRoleDocument({
      decorations: [...'abc'].map(id => makeDecorationLayer(id)),
      groups: [group('A', 'abc')]
    })
  );
  getRoleYRoots(doc).decorations.delete('a');
  const before = yDocToRoleDocument(doc);
  expect(before.groups).toEqual([group('A', 'bc')]);
  const next = {
    ...before,
    decorations: [...before.decorations, makeDecorationLayer('a')],
    layerOrder: [...before.layerOrder, 'a']
  };
  applyRoleDiffToYDoc(doc, before, next);
  expect(yDocToRoleDocument(doc).groups).toEqual(before.groups);
  doc.destroy();
});

function mergeOffline(left: ReturnType<typeof group>[], right: ReturnType<typeof group>[]) {
  const a = new Y.Doc(),
    b = new Y.Doc(),
    restored = new Y.Doc();
  replaceYDocFromRole(
    a,
    makeRoleDocument({
      decorations: [...'abcdxy'].map(id => makeDecorationLayer(id)),
      groups: [group('B', 'cd'), group('A', 'ab'), group('C', 'xy')]
    })
  );
  const seed = Y.encodeStateAsUpdate(a);
  const vector = Y.encodeStateVector(a);
  Y.applyUpdate(b, seed);
  const role = yDocToRoleDocument(a);
  applyRoleDiffToYDoc(a, role, { ...role, groups: left });
  applyRoleDiffToYDoc(b, role, { ...role, groups: right });
  const first = Y.encodeStateAsUpdate(a, vector);
  const second = Y.encodeStateAsUpdate(b, vector);
  Y.applyUpdate(a, second);
  Y.applyUpdate(b, first);
  Y.applyUpdate(restored, Y.mergeUpdates([second, first, seed, second]));
  const merged = yDocToRoleDocument(a);
  expect(yDocToRoleDocument(b)).toEqual(merged);
  expect(yDocToRoleDocument(restored)).toEqual(merged);
  a.destroy();
  b.destroy();
  return restored;
}

it('keeps the same parent across reorder, reload, ungroup and local undo/redo', () => {
  const doc = mergeOffline([group('B', 'cd'), group('A', 'abx')], [group('B', 'cdx'), group('A', 'ab')]);
  const read = createRoleProjection(doc);
  const initial = read();
  expect(initial.groups).toEqual([group('B', 'cd'), group('A', 'abx')]);
  applyRoleDiffToYDoc(doc, initial, { ...initial, groups: [...initial.groups].reverse() });
  const sorted = read();
  expect(sorted.groups).toEqual([...initial.groups].reverse());
  const undo = createRoleUndoManager(doc);
  const next = roleWithUngrouped(sorted, 'A');
  applyRoleDiffToYDoc(doc, sorted, next);
  expect(read().groups).toEqual([group('B', 'cd')]);
  undo.undo();
  expect(read().groups).toEqual(sorted.groups);
  undo.redo();
  const restored = new Y.Doc();
  Y.applyUpdate(restored, Y.encodeStateAsUpdate(doc));
  expect(yDocToRoleDocument(restored).groups).toEqual(next.groups);
  restored.destroy();
  doc.destroy();
});

it('does not let a group with deleted siblings hide a valid membership', () => {
  const doc = mergeOffline([group('B', 'cd'), group('A', 'abx')], [group('B', 'cdx'), group('A', 'ab')]);
  const { decorations } = getRoleYRoots(doc);
  decorations.delete('a');
  decorations.delete('b');
  expect(yDocToRoleDocument(doc).groups).toEqual([group('B', 'cdx')]);
  const restored = new Y.Doc();
  Y.applyUpdate(restored, Y.encodeStateAsUpdate(doc));
  expect(yDocToRoleDocument(restored).groups).toEqual([group('B', 'cdx')]);
  restored.destroy();
  doc.destroy();
});

it('allows a deliberate move to a previously losing parent of a nested group', () => {
  const child = group('C', 'xy');
  const doc = mergeOffline([group('B', 'cd'), group('A', 'ab', 'C'), child], [group('B', 'cd', 'C'), group('A', 'ab'), child]);
  const role = yDocToRoleDocument(doc);
  expect(role.groups).toEqual([group('B', 'cd'), group('A', 'ab', 'C'), child]);
  const next = { ...role, groups: [group('B', 'cd', 'C'), group('A', 'ab'), child] };
  applyRoleDiffToYDoc(doc, role, next);
  expect(yDocToRoleDocument(doc)).toEqual(next);
  doc.destroy();
});

it('breaks a concurrent nesting cycle without dropping either group or reviving the rejected edge', () => {
  const child = group('C', 'xy');
  const doc = mergeOffline([group('B', 'cd'), group('A', 'ab', 'B'), child], [group('B', 'cd', 'A'), group('A', 'ab'), child]);
  const role = yDocToRoleDocument(doc);
  expect(role.groups).toEqual([group('B', 'cd'), group('A', 'ab', 'B'), child]);
  const next = { ...role, groups: [group('B', 'cd'), group('A', 'ab'), child] };
  applyRoleDiffToYDoc(doc, role, next);
  expect(yDocToRoleDocument(doc)).toEqual(next);
  doc.destroy();
});

describe.each([false, true])('versioned placement (compact: %s)', compact => {
  const enableTestPlacement = (doc: Y.Doc) => enablePlacementSlots(doc, compact);
  it('cannot revive the losing half of an offline cycle when the visible edge is ungrouped', () => {
    const one = new Y.Doc(),
      two = new Y.Doc(),
      fresh = new Y.Doc();
    for (const doc of [one, two, fresh]) enableTestPlacement(doc);
    const initial = makeRoleDocument({
      decorations: [...'abcdef'].map(id => makeDecorationLayer(id)),
      groups: [group('A', 'abc'), group('B', 'def')]
    });
    try {
      replaceYDocFromRole(one, initial);
      Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
      for (const [doc, groups] of [
        [one, [group('A', 'abc', 'B'), group('B', 'def')]],
        [two, [group('A', 'abc'), group('B', 'def', 'A')]]
      ] as const) {
        const before = yDocToRoleDocument(doc);
        expect(applyRoleDiffToYDoc(doc, before, { ...before, groups: [...groups] })).toBe(true);
      }
      Y.applyUpdate(one, Y.encodeStateAsUpdate(two, Y.encodeStateVector(one)), 'remote');
      const merged = yDocToRoleDocument(one);
      expect(merged.groups.flatMap(group => group.members.filter(member => member.type === 'group'))).toHaveLength(1);
      const undo = createRoleUndoManager(one);
      expect(applyRoleDiffToYDoc(one, merged, { ...merged, groups: initial.groups })).toBe(true);
      expect(yDocToRoleDocument(one).groups).toEqual(initial.groups);
      undo.undo();
      expect(yDocToRoleDocument(one).groups).toEqual(merged.groups);
      undo.redo();
      Y.applyUpdate(fresh, Y.encodeStateAsUpdate(one));
      expect(yDocToRoleDocument(fresh).groups).toEqual(initial.groups);
    } finally {
      [one, two, fresh].forEach(doc => {
        doc.destroy();
      });
    }
  });

  it('does not attach a layer recreated while group-free to a group restored by an offline peer', () => {
    const a = new Y.Doc(),
      b = new Y.Doc();
    enableTestPlacement(a);
    enableTestPlacement(b);
    try {
      replaceYDocFromRole(
        a,
        makeRoleDocument({
          decorations: [...'abx'].map(id => makeDecorationLayer(id)),
          groups: [group('A', 'abx')]
        })
      );
      const undo = createRoleUndoManager(a);
      const old = yDocToRoleDocument(a);
      expect(applyRoleDiffToYDoc(a, old, { ...old, groups: [] })).toBe(true);
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a), 'remote');
      const ungrouped = yDocToRoleDocument(b);
      expect(
        applyRoleDiffToYDoc(b, ungrouped, {
          ...ungrouped,
          decorations: ungrouped.decorations.filter(layer => layer.id !== 'x'),
          layerOrder: ungrouped.layerOrder.filter(id => id !== 'x')
        })
      ).toBe(true);
      expect(
        applyRoleDiffToYDoc(b, yDocToRoleDocument(b), {
          ...ungrouped,
          decorations: ungrouped.decorations.map(layer => (layer.id === 'x' ? { ...layer, x: 99 } : layer))
        })
      ).toBe(true);
      undo.undo();
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), 'remote');
      const result = yDocToRoleDocument(b);
      expect(result.groups).toEqual([group('A', 'ab')]);
      expect(result.decorations.find(layer => layer.id === 'x')?.x).toBe(99);
    } finally {
      a.destroy();
      b.destroy();
    }
  });
  it.each([
    ['layer', 'C', false],
    ['layer', null, false],
    ['group', 'C', false],
    ['group', null, false],
    ['layer', 'C', true],
    ['layer', null, true],
    ['group', 'C', true],
    ['group', null, true]
  ] as const)('undoing an overwritten %s move retains the peer destination %s (source dissolved: %s)', (kind, destination, dissolved) => {
    const a = new Y.Doc(),
      b = new Y.Doc(),
      fresh = new Y.Doc();
    const child = kind === 'layer' ? 'x' : 'N';
    const move = (doc: Y.Doc, owner: string | null) => {
      const before = yDocToRoleDocument(doc);
      const groups = before.groups
        .map(g => {
          const members = g.members.filter(member => member.type !== kind || member.id !== child);
          if (g.id === owner) members.push({ type: kind, id: child });
          return { ...g, members };
        })
        .filter(g => g.members.length >= 2 || g.members.some(member => member.type === 'group'));
      expect(applyRoleDiffToYDoc(doc, before, { ...before, groups })).toBe(true);
    };
    const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
    const verify = (doc: Y.Doc, expected: string | null) => {
      const groups = yDocToRoleDocument(doc).groups;
      const owners = groups.filter(g => g.members.some(member => member.type === kind && member.id === child));
      expect(owners.map(g => g.id)).toEqual(expected === null ? [] : [expected]);
    };
    try {
      const initialSource = kind === 'group' ? group('A', dissolved ? 'a' : 'ab', 'N') : group('A', dissolved ? 'ax' : 'abx');
      replaceYDocFromRole(
        a,
        makeRoleDocument({
          decorations: [...'abcdefxy'].map(id => makeDecorationLayer(id)),
          groups: [initialSource, group('B', 'cd'), group('C', 'ef'), ...(kind === 'group' ? [group('N', 'xy')] : [])]
        })
      );
      sync(a, b);
      const undo = createRoleUndoManager(a);
      move(a, 'B');
      expect(yDocToRoleDocument(a).groups.some(g => g.id === 'A')).toBe(!dissolved);
      undo.undo();
      verify(a, 'A');
      undo.redo();
      sync(a, b);
      verify(b, 'B');

      move(b, destination);
      sync(b, a);
      verify(a, destination);
      undo.undo();
      sync(a, b);
      sync(b, fresh);
      for (const doc of [a, b, fresh]) verify(doc, destination);
      undo.redo();
      sync(a, b);
      sync(b, fresh);
      for (const doc of [a, b, fresh]) verify(doc, destination);
    } finally {
      a.destroy();
      b.destroy();
      fresh.destroy();
    }
  });

  it.each([
    ['layer', 'C', false],
    ['layer', null, false],
    ['group', 'C', false],
    ['group', null, false],
    ['layer', 'C', true],
    ['layer', null, true],
    ['group', 'C', true],
    ['group', null, true]
  ] as const)('retains the explicit offline destination when undoing a %s move to %s (third peer: %s)', (kind, destination, newerMove) => {
    const docs = Array.from({ length: 4 }, () => new Y.Doc());
    docs.forEach(enableTestPlacement);
    const [a, b, fresh1, fresh2] = docs;
    const child = kind === 'layer' ? 'x' : 'N';
    const initial = makeRoleDocument({
      decorations: [...'abcdefijxy'].map(id => makeDecorationLayer(id)),
      groups: [
        kind === 'layer' ? group('A', 'abx') : group('A', 'ab', 'N'),
        group('B', 'cd'),
        group('C', 'ef'),
        group('D', 'ij'),
        ...(kind === 'group' ? [group('N', 'xy')] : [])
      ]
    });
    const move = (doc: Y.Doc, target: string | null) => {
      const before = yDocToRoleDocument(doc);
      const groups = before.groups.map(g => ({
        ...g,
        members: [...g.members.filter(member => member.type !== kind || member.id !== child), ...(g.id === target ? [{ type: kind, id: child }] : [])]
      }));
      expect(applyRoleDiffToYDoc(doc, before, { ...before, groups })).toBe(true);
    };
    const owners = (doc: Y.Doc) =>
      yDocToRoleDocument(doc)
        .groups.filter(g => g.members.some(m => m.type === kind && m.id === child))
        .map(g => g.id);
    try {
      replaceYDocFromRole(a, initial);
      const undo = createRoleUndoManager(a);
      move(a, 'B');
      const base = Y.encodeStateAsUpdate(a);
      const vector = Y.encodeStateVector(a);
      Y.applyUpdate(b, base, 'remote');
      const peerUndo = createRoleUndoManager(b);
      const inverses: Uint8Array[] = [];
      const capture = (update: Uint8Array) => inverses.push(update);
      a.on('update', capture);
      undo.undo();
      a.off('update', capture);
      expect(inverses).toHaveLength(1);
      move(b, destination);
      const desired = destination ? [destination] : [];
      expect(owners(a)).toEqual(['A']);
      expect(owners(b)).toEqual(desired);
      const inverse = inverses[0];
      const explicit = Y.encodeStateAsUpdate(b, vector);
      Y.applyUpdate(a, explicit, 'remote');
      Y.applyUpdate(b, inverse, 'remote');
      for (const [doc, updates] of [
        [fresh1, [inverse, explicit]],
        [fresh2, [explicit, inverse]]
      ] as const) {
        Y.applyUpdate(doc, base, 'remote');
        for (const update of updates) Y.applyUpdate(doc, update, 'remote');
      }
      for (const doc of docs) {
        expect(yDocToRoleDocument(doc)).toEqual(yDocToRoleDocument(a));
        expect(owners(doc)).toEqual(desired);
        expect(
          yDocToRoleDocument(doc)
            .decorations.map(layer => layer.id)
            .sort()
        ).toEqual(initial.decorations.map(layer => layer.id).sort());
      }
      const newest = newerMove ? ['D'] : undefined;
      if (newest) {
        move(fresh1, 'D');
        Y.applyUpdate(b, Y.encodeStateAsUpdate(fresh1, Y.encodeStateVector(b)), 'remote');
        expect(owners(b)).toEqual(newest);
      }
      peerUndo.undo();
      expect(owners(b)).toEqual(newest ?? ['A']);
      peerUndo.redo();
      expect(owners(b)).toEqual(newest ?? desired);
    } finally {
      docs.forEach(doc => {
        doc.destroy();
      });
    }
  });

  it('keeps placement ordering monotonic after Undo and a full snapshot reload', () => {
    const doc = new Y.Doc(),
      reloaded = new Y.Doc();
    const seed = makeRoleDocument({
      decorations: [...'abcdx'].map(id => makeDecorationLayer(id)),
      groups: [group('A', 'abx'), group('B', 'cd')]
    });
    try {
      replaceYDocFromRole(doc, seed);
      enableTestPlacement(doc);
      const undo = createRoleUndoManager(doc);
      const move = (replica: Y.Doc) => {
        const before = yDocToRoleDocument(replica);
        expect(applyRoleDiffToYDoc(replica, before, { ...before, groups: [group('A', 'ab'), group('B', 'cdx')] })).toBe(true);
        return placements(getRoleYRoots(replica).decorations.get('x')!)[0]?.sequence;
      };
      const first = move(doc);
      expect(first).toBeGreaterThan(0);
      undo.undo();
      expect(placements(getRoleYRoots(doc).decorations.get('x')!)).toHaveLength(0);
      Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(doc));
      enableTestPlacement(reloaded);
      expect(move(reloaded)).toBeGreaterThan(first!);
    } finally {
      doc.destroy();
      reloaded.destroy();
    }
  });

  const replacementCases = (['layer', 'group'] as const).flatMap(kind => [
    ...(['import', 'recreate'] as const).flatMap(mode => (['C', null] as const).map(target => [kind, mode, target, 'keep'] as const)),
    ...(['observed removal', 'concurrent removal', 'concurrent parent recreation'] as const).map(
      destinationChange => [kind, 'recreate', 'C', destinationChange] as const
    )
  ]);

  it.each(replacementCases)(
    'keeps same-ID %s placement valid through offline Undo/Redo (%s to %s; destination: %s)',
    (kind, mode, target, destinationChange) => {
      const a = new Y.Doc(),
        b = new Y.Doc(),
        c = new Y.Doc(),
        fresh = new Y.Doc();
      const docs = [a, b, c, fresh];
      docs.forEach(enableTestPlacement);
      const sync = (from: Y.Doc, to: Y.Doc) => {
        Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
      };
      const child = kind === 'layer' ? 'x' : 'N';
      const subtree = kind === 'group' ? [group('N', 'xy')] : [];
      const inGroup = (parent: string, layers: string, to: string | null) =>
        group(parent, kind === 'layer' && parent === to ? layers + child : layers, kind === 'group' && parent === to ? child : '');
      const tree = (to: string | null) => [inGroup('A', 'ab', to), inGroup('B', 'cd', to), inGroup('C', 'ef', to), ...subtree];
      const owner = (doc: Y.Doc) => yDocToRoleDocument(doc).groups.flatMap(g => (g.members.some(m => m.type === kind && m.id === child) ? [g.id] : []));
      try {
        replaceYDocFromRole(
          a,
          makeRoleDocument({
            decorations: [...'abcdefxy'].map(id => makeDecorationLayer(id)),
            groups: tree('A')
          })
        );
        const undo = createRoleUndoManager(a);
        const initial = yDocToRoleDocument(a);
        expect(applyRoleDiffToYDoc(a, initial, { ...initial, groups: tree('B') })).toBe(true);
        sync(a, b);
        sync(a, c);
        const peer = yDocToRoleDocument(b);
        const next = {
          ...peer,
          decorations: peer.decorations.map(layer => (kind === 'layer' && layer.id === child ? { ...layer, x: 99 } : layer)),
          groups: tree(target).map(g => (g.id === child ? { ...g, name: 'Replacement group' } : g))
        };
        if (mode === 'import') replaceYDocFromRole(b, next);
        else {
          expect(
            applyRoleDiffToYDoc(b, peer, {
              ...peer,
              decorations: peer.decorations.filter(layer => kind !== 'layer' || layer.id !== child),
              layerOrder: peer.layerOrder.filter(id => kind !== 'layer' || id !== child),
              groups: tree(null).filter(g => g.id !== child)
            })
          ).toBe(true);
          expect(applyRoleDiffToYDoc(b, yDocToRoleDocument(b), next)).toBe(true);
        }
        expect(owner(b)).toEqual(target ? [target] : []);
        if (destinationChange !== 'keep') {
          const remover = destinationChange === 'observed removal' ? b : c;
          const beforeRemoval = yDocToRoleDocument(remover);
          expect(
            applyRoleDiffToYDoc(remover, beforeRemoval, {
              ...beforeRemoval,
              groups: beforeRemoval.groups.filter(g => g.id !== 'C')
            })
          ).toBe(true);
          if (destinationChange === 'concurrent parent recreation') {
            const beforeAdd = yDocToRoleDocument(c);
            expect(
              applyRoleDiffToYDoc(c, beforeAdd, {
                ...beforeAdd,
                groups: [...beforeAdd.groups, { ...group('C', 'ef'), name: 'Replacement C' }]
              })
            ).toBe(true);
          }
        }
        const expectedOwner = target && destinationChange === 'keep' ? [target] : [];
        undo.undo();
        expect(owner(a)).toEqual(['A']);
        sync(a, b);
        sync(c, b);
        sync(b, a);
        for (const doc of [a, b]) expect(owner(doc)).toEqual(expectedOwner);
        undo.redo();
        sync(a, b);
        sync(b, c);
        sync(b, fresh);
        for (const doc of docs) {
          expect(owner(doc)).toEqual(expectedOwner);
          const result = yDocToRoleDocument(doc);
          if (destinationChange === 'concurrent parent recreation') {
            expect(result.groups.find(g => g.id === 'C')?.name).toBe('Replacement C');
          } else if (destinationChange !== 'keep') {
            expect(result.groups.some(g => g.id === 'C')).toBe(false);
          }
          if (kind === 'layer') expect(result.decorations.find(layer => layer.id === child)?.x).toBe(99);
          else expect(result.groups.find(g => g.id === child)?.name).toBe('Replacement group');
        }
      } finally {
        docs.forEach(doc => {
          doc.destroy();
        });
      }
    }
  );
});

it('repins a contested member in an unchanged group when editing another compact group', () => {
  const peers = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
  const [left, right, settler] = peers;
  peers.forEach((doc, i) => {
    doc.clientID = 301 + i;
    enablePlacementSlots(doc, true);
  });
  const groups = [group('A', 'ab'), group('B', 'cd'), group('C', 'ef')];
  const seed = makeRoleDocument({ decorations: [...'abcdefxy'].map(id => makeDecorationLayer(id)), groups });
  const owner = (doc: Y.Doc) => yDocToRoleDocument(doc).groups.find(g => g.members.some(member => member.type === 'layer' && member.id === 'x'))?.id;
  function move(doc: Y.Doc, child: string, target: string) {
    const before = yDocToRoleDocument(doc);
    expect(
      applyRoleDiffToYDoc(doc, before, {
        ...before,
        groups: before.groups.map(g =>
          g.id === target
            ? {
                ...g,
                members: [...g.members, { type: 'layer', id: child }]
              }
            : g
        )
      })
    ).toBe(true);
  }
  try {
    replaceYDocFromRole(left, seed);
    const initial = Y.encodeStateAsUpdate(left);
    for (const reader of [right, settler]) Y.applyUpdate(reader, initial);
    move(left, 'x', 'A');
    move(right, 'x', 'B');
    for (const author of [left, right]) {
      Y.applyUpdate(settler, Y.encodeStateAsUpdate(author, Y.encodeStateVector(settler)), 'remote');
    }
    const settled = owner(settler);
    expect(['A', 'B']).toContain(settled);
    const entity = getRoleYRoots(settler).decorations.get('x')!;
    expect(new Set(placements(entity).map(placement => placement.sequence)).size).toBe(1);
    const undo = createRoleUndoManager(settler);
    move(settler, 'y', 'C');
    const repin = placements(entity).find(placement => placement.slot === 'placement:' + settler.clientID);
    expect(repin?.parent).toBe(settled);
    expect(owner(settler)).toBe(settled);
    undo.undo();
    expect(owner(settler)).toBe(settled);
    expect(yDocToRoleDocument(settler).groups.find(g => g.id === 'C')?.members).toEqual(groups[2].members);
  } finally {
    peers.forEach(doc => {
      doc.destroy();
    });
  }
});

it('keeps a valid nested forest ordered and falls back when its child loses a member', () => {
  const doc = new Y.Doc();
  try {
    replaceYDocFromRole(
      doc,
      makeRoleDocument({
        decorations: [...'abcde'].map(id => makeDecorationLayer(id)),
        groups: [group('outer', 'c', 'I'), group('I', 'ba'), group('other', 'de')]
      })
    );
    const read = createRoleProjection(doc);
    const original = read();
    expect(original.groups).toEqual([group('outer', 'c', 'I'), group('I', 'ba'), group('other', 'de')]);
    const roots = getRoleYRoots(doc);
    roots.decorations.delete('a');
    const beforeRead = Y.encodeStateAsUpdate(doc);
    expect(read().groups).toEqual([group('other', 'de')]);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(beforeRead);
  } finally {
    doc.destroy();
  }
});

it('projects 10,000 nested shared groups and resolves a remote cycle without recursion or extra writes', () => {
  const depth = 10_000;
  const id = (i: number) => `deep-${String(i).padStart(5, '0')}`;
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  try {
    replaceYDocFromRole(doc, makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')] }));
    const roots = getRoleYRoots(doc);
    doc.transact(() => {
      for (let i = 0; i < depth; i++) {
        const map = new Y.Map<unknown>();
        const members = new Y.Map<string>();
        map.set('name', id(i));
        map.set('visible', true);
        map.set('orderKey', id(i));
        if (i + 1 < depth) members.set(`g:${id(i + 1)}`, 'V');
        else {
          members.set('l:a', 'U');
          members.set('l:b', 'V');
        }
        map.set('members', members);
        roots.groups.set(id(i), map);
      }
    });
    const seed = Y.encodeStateAsUpdate(doc);
    const canonical = yDocToRoleDocument(doc);
    expect(canonical.groups).toHaveLength(depth);
    expect(Buffer.compare(Y.encodeStateAsUpdate(doc), seed)).toBe(0);
    enablePlacementSlots(doc);
    const last = roots.groups.get(id(depth - 1))?.get('members') as Y.Map<string>;
    last.set(`g:${id(0)}`, 'W');
    const bytes = Y.encodeStateAsUpdate(doc);
    Y.applyUpdate(peer, bytes);
    const resolved = yDocToRoleDocument(doc);
    expect(resolved.groups).toHaveLength(depth);
    expect(resolved.groups.at(-1)?.members).toEqual([
      { type: 'layer', id: 'a' },
      { type: 'layer', id: 'b' }
    ]);
    expect(yDocToRoleDocument(peer)).toEqual(resolved);
    expect(Buffer.compare(Y.encodeStateAsUpdate(doc), bytes)).toBe(0);
    expect(Buffer.compare(Y.encodeStateAsUpdate(peer), bytes)).toBe(0);
  } finally {
    doc.destroy();
    peer.destroy();
  }
}, 20_000);
