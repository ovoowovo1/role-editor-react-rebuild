import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { roleWithUngrouped } from '../editor/editorGroupMutations';
import { rememberDraggedLayer, rememberExplicitUngroup } from '../editor/ungroupCommandIntent';
import { createRoleUndoManager } from './roleUndo';
import { recordUngroupIntent } from './ungroupIntent';
import { applyRoleDiffToYDoc, replaceYDocFromRole, yDocToRoleDocument as roleOf } from './roleYjsSchema';

const layer = (id: string) => ({ type: 'layer' as const, id });
const group = (id: string) => ({ type: 'group' as const, id });
const owner = (doc: Y.Doc) => roleOf(doc).groups?.find(g => g.members.some(m => m.id === 'x'))?.id ?? 'root';
const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

function fixture(nested: boolean, count: number, authorId = 101) {
  const seed = new Y.Doc({ gc: false });
  const a = new Y.Doc({ gc: false });
  const b = new Y.Doc({ gc: false });
  const relay = new Y.Doc();
  seed.clientID = 100;
  a.clientID = authorId;
  b.clientID = 102;
  replaceYDocFromRole(
    seed,
    makeRoleDocument({
      decorations: ['x', 'a', 'b', 'c', 'd', 'p', 'e1', 'e2'].map(id => makeDecorationLayer(id)),
      groups: [
        ...(nested ? [makeDecorationGroup('P', { members: [group('S'), group('D'), group('E'), layer('p')] })] : []),
        makeDecorationGroup('S', { members: ['x', 'a', 'b'].slice(0, count).map(layer) }),
        makeDecorationGroup('D', { members: ['c', 'd'].map(layer) }),
        makeDecorationGroup('E', { members: ['e1', 'e2'].map(layer) })
      ]
    })
  );
  for (const peer of [a, b, relay]) sync(seed, peer);
  const history = createRoleUndoManager(a);
  return {
    seed,
    a,
    b,
    relay,
    history,
    dispose() {
      history.destroy();
      for (const doc of [seed, a, b, relay]) doc.destroy();
    }
  };
}

function drag(doc: Y.Doc, id: string, destination: string | null, autoDissolve = false) {
  const before = roleOf(doc);
  const groups = (before.groups ?? []).map(g => ({
    ...g,
    members: [...g.members.filter(m => m.type !== 'layer' || m.id !== id), ...(g.id === destination ? [layer(id)] : [])]
  }));
  const after = { ...before, groups };
  expect(
    applyRoleDiffToYDoc(
      doc,
      before,
      rememberDraggedLayer(autoDissolve && groups.find(g => g.id === 'S')?.members.length === 1 ? roleWithUngrouped(after, 'S') : after, id)
    )
  ).toBe(true);
}

function ungroup(doc: Y.Doc) {
  const before = roleOf(doc);
  expect(applyRoleDiffToYDoc(doc, before, rememberExplicitUngroup(roleWithUngrouped(before, 'S'), 'S'))).toBe(true);
}

const cases = [2, 3].flatMap(count =>
  [false, true].flatMap(nested =>
    [false, true].flatMap(peerRoots => [false, true].flatMap(compacted => [false, true].map(reverse => ({ count, nested, peerRoots, compacted, reverse }))))
  )
);

it.each(cases)(
  'keeps only the valid historical transfer ($count, nested=$nested, root=$peerRoots, compacted=$compacted, reverse=$reverse)',
  ({ count, nested, peerRoots, compacted, reverse }) => {
    const { seed, a, b, relay, history, dispose } = fixture(nested, count);
    try {
      drag(a, 'x', 'D', true);
      const originalMove = Y.encodeStateAsUpdate(a, Y.encodeStateVector(seed));
      history.undo();
      expect(owner(a)).toBe('S');
      ungroup(b);
      if (peerRoots) {
        Y.applyUpdate(b, originalMove);
        expect(owner(b)).toBe('D');
        drag(b, 'x', null);
      }
      const changesA = Y.encodeStateAsUpdate(a, Y.encodeStateVector(seed));
      const changesB = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
      for (const data of reverse ? [changesB, changesA] : [changesA, changesB]) Y.applyUpdate(relay, data);
      Y.applyUpdate(a, compacted ? Y.encodeStateAsUpdate(relay, Y.encodeStateVector(a)) : changesB);

      const fallback = peerRoots || !nested ? 'root' : 'P';
      expect(owner(a)).toBe(fallback);
      history.redo();
      expect(owner(a)).toBe(peerRoots ? 'root' : 'D');
      history.undo();
      expect(owner(a)).toBe(fallback);
      sync(a, relay);
      const fresh = new Y.Doc();
      try {
        sync(relay, fresh);
        expect(owner(fresh)).toBe(fallback);
        expect(roleOf(fresh).groups?.some(g => g.id === 'S')).toBe(false);
        expect(roleOf(fresh).decorations.filter(d => d.id === 'x')).toHaveLength(1);
      } finally {
        fresh.destroy();
      }
    } finally {
      dispose();
    }
  }
);

it.each([false, true])('does not mistake an old replay with a new clock for a fresh action (nested=%s)', nested => {
  const { a, b, history, dispose } = fixture(nested, 3, 17);
  try {
    drag(a, 'x', 'D');
    ungroup(b);
    sync(b, a);
    sync(a, b);
    drag(a, 'a', 'E');
    sync(a, b);
    history.undo();
    history.undo();
    sync(a, b);
    history.redo();
    sync(a, b);
    expect(owner(b)).toBe('D');
    history.undo(); // peer still sees the replayed earlier move
    drag(b, 'x', null);
    sync(b, a);
    expect(owner(a)).toBe('root');
    history.redo();
    expect(owner(a)).toBe('root');
  } finally {
    dispose();
  }
});

it('retains a peer root drop after replaying a batch historical transfer with many prior Ungroup intents', () => {
  const ids = Array.from({ length: 20 }, (_, i) => 'batch-' + i);
  const seed = new Y.Doc({ gc: false });
  const a = new Y.Doc({ gc: false });
  const b = new Y.Doc({ gc: false });
  seed.clientID = 50;
  a.clientID = 51;
  b.clientID = 52;
  const grouped = new Set(ids);
  replaceYDocFromRole(
    seed,
    makeRoleDocument({
      decorations: [...ids, 'a', 'b', 'c', 'd', 'p', 'e1', 'e2'].map(id => makeDecorationLayer(id)),
      groups: [
        makeDecorationGroup('P', { members: [group('S'), group('D'), group('E'), layer('p')] }),
        makeDecorationGroup('S', { members: [...ids, 'a', 'b'].map(layer) }),
        makeDecorationGroup('D', { members: ['c', 'd'].map(layer) }),
        makeDecorationGroup('E', { members: ['e1', 'e2'].map(layer) })
      ]
    })
  );
  seed.transact(() => {
    for (let i = 0; i < 1000; i++) recordUngroupIntent(seed, 'prior-' + i, Y.getState(seed.store, seed.clientID));
  });
  sync(seed, a);
  sync(seed, b);
  const history = createRoleUndoManager(a);
  const ownerOf = (doc: Y.Doc, id: string) => roleOf(doc).groups?.find(g => g.members.some(m => m.id === id))?.id ?? 'root';
  try {
    const before = roleOf(a);
    const next = {
      ...before,
      groups: before.groups?.map(g => ({
        ...g,
        members: g.id === 'S' ? g.members.filter(member => !grouped.has(member.id)) : g.id === 'D' ? [...g.members, ...ids.map(layer)] : g.members
      }))
    };
    expect(applyRoleDiffToYDoc(a, before, next)).toBe(true);
    ungroup(b);
    sync(b, a);
    sync(a, b);
    drag(a, 'a', 'E');
    sync(a, b);
    history.undo();
    history.undo();
    sync(a, b);
    history.redo();
    sync(a, b);
    for (const id of ids) expect(ownerOf(b, id)).toBe('D');
    history.undo();
    drag(b, ids[0], null);
    sync(b, a);
    expect(ownerOf(a, ids[0])).toBe('root');
    history.redo();
    sync(a, b);
    expect(ownerOf(a, ids[0])).toBe('root');
    expect(ownerOf(b, ids[0])).toBe('root');
    const fresh = new Y.Doc();
    try {
      sync(b, fresh);
      expect(roleOf(fresh)).toEqual(roleOf(a));
    } finally {
      fresh.destroy();
    }
  } finally {
    history.destroy();
    for (const doc of [seed, a, b]) doc.destroy();
  }
});

it('retains exact shadowed parent edges when undoing a large move and preserves a later peer root drop', () => {
  const ids = Array.from({ length: 80 }, (_, i) => 'shadowed-' + i);
  const moved = new Set(ids);
  const seed = new Y.Doc({ gc: false });
  const a = new Y.Doc({ gc: false });
  const b = new Y.Doc({ gc: false });
  seed.clientID = 80;
  a.clientID = 81;
  b.clientID = 82;
  replaceYDocFromRole(
    seed,
    makeRoleDocument({
      decorations: [...ids, 's1', 's2', 'd1', 'd2', 'p'].map(id => makeDecorationLayer(id)),
      groups: [
        makeDecorationGroup('P', { members: [group('S'), group('D'), layer('p')] }),
        makeDecorationGroup('S', { members: [...ids, 's1', 's2'].map(layer) }),
        makeDecorationGroup('D', { members: ['d1', 'd2'].map(layer) })
      ]
    })
  );
  sync(seed, a);
  sync(seed, b);
  const history = createRoleUndoManager(a);
  const ownerOf = (doc: Y.Doc, id: string) => roleOf(doc).groups?.find(g => g.members.some(m => m.id === id))?.id ?? 'root';
  try {
    const before = roleOf(a);
    expect(
      applyRoleDiffToYDoc(a, before, {
        ...before,
        groups: before.groups?.map(g => ({
          ...g,
          members: g.id === 'S' ? g.members.filter(m => !moved.has(m.id)) : g.id === 'D' ? [...g.members, ...ids.map(layer)] : g.members
        }))
      })
    ).toBe(true);
    ungroup(b);
    sync(b, a);
    sync(a, b);
    for (const id of ids) expect(ownerOf(a, id)).toBe('D');
    history.undo();
    sync(a, b);
    for (const id of ids) expect(ownerOf(b, id)).toBe('P');
    drag(b, ids[0], null);
    sync(b, a);
    history.redo();
    sync(a, b);
    expect(ownerOf(a, ids[0])).toBe('root');
    expect(ownerOf(b, ids[0])).toBe('root');
    for (const id of ids.slice(1)) {
      expect(ownerOf(a, id)).toBe('D');
      expect(ownerOf(b, id)).toBe('D');
    }
    const fresh = new Y.Doc();
    try {
      sync(b, fresh);
      expect(roleOf(fresh)).toEqual(roleOf(a));
    } finally {
      fresh.destroy();
    }
  } finally {
    history.destroy();
    for (const doc of [seed, a, b]) doc.destroy();
  }
});
