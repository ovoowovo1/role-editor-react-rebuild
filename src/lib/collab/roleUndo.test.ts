import { enablePlacementSlots } from './rolePlacementSlots';
import { replaceDecorationGroupBatchIntoRole } from '../editor/editorImportMerge';
import { DEFAULT_INSERT_SETTINGS } from '../editor/editorInsertSettings';
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { applyTranslateDelta } from '../editor/editorTransformUtils';
import { createRoleUndoManager } from './roleUndo';
import { recordUngroupIntent } from './ungroupIntent';
import { applyRoleDiffToYDoc, createRoleProjection, getRoleYRoots, LOCAL_YJS_ORIGIN, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';

function role(name: string, x: number) {
  return makeRoleDocument({
    name,
    positionRange: 60,
    decorations: [makeDecorationLayer('shared', { x }), makeDecorationLayer(name)],
    groups: [
      makeDecorationGroup(name, {
        members: [
          { type: 'layer', id: 'shared' },
          { type: 'layer', id: name }
        ]
      })
    ]
  });
}

it('replaying an addition preserves subsequent remote edits and creates no undo entry', () => {
  const { a, b, read, manager } = pair();
  const before = read();
  const added = {
    ...before,
    decorations: [...before.decorations, makeDecorationLayer('extra'), makeDecorationLayer('other')],
    layerOrder: [...before.layerOrder, 'extra', 'other'],
    groups: [
      ...(before.groups ?? []),
      makeDecorationGroup('extra-group', {
        members: [
          { type: 'layer', id: 'extra' },
          { type: 'layer', id: 'other' }
        ]
      })
    ]
  };
  expect(applyRoleDiffToYDoc(a, before, added)).toBe(true);
  sync(a, b);
  const remote = yDocToRoleDocument(b);
  applyRoleDiffToYDoc(b, remote, {
    ...remote,
    decorations: remote.decorations.map(d => (d.id === 'extra' ? { ...d, x: 88 } : d)),
    layerOrder: ['extra', 'other', ...before.layerOrder],
    groups: remote.groups!.map(g => (g.id === 'extra-group' ? { ...g, name: 'remote' } : g)).reverse()
  });
  sync(b, a);
  const expected = read();
  expect(expected.layerOrder[0]).toBe('extra');
  expect(expected.groups![0].name).toBe('remote');
  expect(expected.decorations[0].x).toBe(88);
  const count = manager.undoStack.length;
  const changed = applyRoleDiffToYDoc(a, before, added);
  expect(read()).toEqual(expected);
  expect(changed).toBe(false);
  expect(manager.undoStack).toHaveLength(count);
  // A fresh addition in the same batch must still be applied and undoable.
  expect(
    applyRoleDiffToYDoc(a, before, {
      ...added,
      decorations: [...added.decorations, makeDecorationLayer('fresh')],
      layerOrder: [...added.layerOrder, 'fresh']
    })
  ).toBe(true);
  sync(a, b);
  expect(yDocToRoleDocument(b).layerOrder).toEqual([...expected.layerOrder, 'fresh']);
  manager.undo();
  sync(a, b);
  expect(yDocToRoleDocument(b)).toEqual(expected);
  a.destroy();
  b.destroy();
});

it.each(['move', 'rename', 'delete', 'reorder'])('ignores stale %s after remote recreation under the same IDs', action => {
  const { a, b, read, manager } = pair();
  const stale = read();
  const old = yDocToRoleDocument(b);
  const empty = { ...old, decorations: [], groups: [], layerOrder: ['head'] };
  applyRoleDiffToYDoc(b, old, empty);
  applyRoleDiffToYDoc(b, empty, { ...old, decorations: old.decorations.map(d => ({ ...d, x: 99 })) });
  sync(b, a);
  const fresh = read();
  expect(fresh.decorations[0].x).toBe(99);
  const next =
    action === 'move'
      ? applyTranslateDelta(stale, ['shared'], 3, 0)
      : action === 'delete'
        ? empty
        : action === 'rename'
          ? { ...stale, groups: stale.groups!.map(g => ({ ...g, name: 'late' })) }
          : { ...stale, layerOrder: [...stale.layerOrder].reverse() };
  expect(applyRoleDiffToYDoc(a, stale, next)).toBe(false);
  expect(read()).toEqual(fresh);
  expect(manager.canUndo()).toBe(false);
  expect(applyRoleDiffToYDoc(a, fresh, applyTranslateDelta(fresh, ['shared'], 1, 0))).toBe(true);
  expect(read().decorations[0].x).toBe(100);
  a.destroy();
  b.destroy();
});

it.each(['transform', 'fields'])('a repeated %s already applied by a peer preserves local redo', kind => {
  const { a, b, read, manager } = pair();
  const initial = read();
  applyRoleDiffToYDoc(a, initial, { ...initial, headLayer: { ...initial.headLayer, y: 27 } });
  manager.undo();
  expect(manager.canRedo()).toBe(true);
  const before = read();
  const after =
    kind === 'transform'
      ? applyTranslateDelta(before, ['shared'], 3, 0)
      : {
          ...before,
          name: 'merged',
          positionRange: 90,
          headLayer: { ...before.headLayer, x: 5 },
          groups: before.groups!.map(g => ({ ...g, name: 'new' })),
          decorations: before.decorations.map(d => ({ ...d, x: 42 }))
        };
  applyRoleDiffToYDoc(b, before, after);
  sync(b, a);
  const state = Y.encodeStateVector(a);
  const changed = applyRoleDiffToYDoc(a, before, after);
  expect(manager.canRedo()).toBe(true);
  expect(changed).toBe(false);
  expect(Y.encodeStateVector(a)).toEqual(state);
  manager.redo();
  expect(read().headLayer.y).toBe(27);
  a.destroy();
  b.destroy();
});

it.each(['author first', 'peer first', 'offline'])('undo of both concurrent replacements and their predecessor (%s)', order => {
  const { a, b, read, manager } = pair();
  const base = read();
  const prior = role('prior', 55);
  replaceYDocFromRole(a, prior);
  sync(a, b);
  const remote = createRoleUndoManager(b);
  replaceYDocFromRole(a, role('one', 1));
  replaceYDocFromRole(b, role('two', 2));
  sync(a, b);
  sync(b, a);
  if (order === 'peer first') {
    remote.undo();
    sync(b, a);
    manager.undo();
  } else {
    manager.undo();
    if (order !== 'offline') sync(a, b);
    remote.undo();
  }
  sync(a, b);
  sync(b, a);
  expect(read()).toEqual(prior);
  manager.undo();
  sync(a, b);
  expect(read()).toEqual(base);
  expect(yDocToRoleDocument(b)).toEqual(base);
  manager.redo();
  sync(a, b);
  expect(yDocToRoleDocument(b)).toEqual(prior);
  a.destroy();
  b.destroy();
});

it('does not revive a withdrawn import when a later replacement is undone offline', () => {
  const { a, b, read, manager } = pair();
  const base = read();
  const prior = role('prior', 55);
  replaceYDocFromRole(a, prior);
  sync(a, b);
  const remote = createRoleUndoManager(b);
  const latest = role('latest', 9);
  replaceYDocFromRole(b, latest);
  sync(b, a);
  manager.undo();
  expect(read()).toEqual(latest);
  remote.undo();
  const restored = new Y.Doc();
  Y.applyUpdate(restored, Y.mergeUpdates([Y.encodeStateAsUpdate(b), Y.encodeStateAsUpdate(a)]));
  expect(yDocToRoleDocument(restored)).toEqual(base);
  sync(a, b);
  sync(b, a);
  expect(read()).toEqual(base);
  manager.redo();
  sync(a, b);
  expect(yDocToRoleDocument(b)).toEqual(prior);
  remote.redo();
  sync(b, a);
  expect(read()).toEqual(latest);
  restored.destroy();
  a.destroy();
  b.destroy();
});

it('projects missing timestamps identically after incremental updates and a fresh join', () => {
  const { a, b, read } = pair();
  read();
  getRoleYRoots(b).meta.delete('updatedAt');
  sync(b, a);
  const restored = new Y.Doc();
  sync(a, restored);
  expect(read()).toEqual(yDocToRoleDocument(restored));
  expect(read().updatedAt).toBe('1970-01-01T00:00:00.000Z');
  restored.destroy();
  a.destroy();
  b.destroy();
});

function sync(from: Y.Doc, to: Y.Doc) {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
}

function pair() {
  const a = new Y.Doc(),
    b = new Y.Doc();
  a.clientID = 300;
  b.clientID = 200;
  replaceYDocFromRole(a, role('seed', 42), 'seed');
  sync(a, b);
  return { a, b, read: createRoleProjection(a), manager: createRoleUndoManager(a) };
}

it.each([false, true])('undo retains remote scalars through another local edit and redo (nested roots: %s)', imported => {
  const { a, b, read, manager } = pair();
  if (imported) {
    replaceYDocFromRole(a, role('second', 42));
    sync(a, b);
  }
  for (const doc of [a, b]) {
    const before = yDocToRoleDocument(doc);
    const value = doc === a ? 60 : 90;
    applyRoleDiffToYDoc(doc, before, {
      ...before,
      name: String(value),
      headLayer: { ...before.headLayer, rotation: value },
      decorations: before.decorations.map(d => (d.id === 'shared' ? { ...d, x: value } : d))
    });
  }
  const before = read();
  applyRoleDiffToYDoc(a, before, applyTranslateDelta(before, ['shared'], 1, 0));
  sync(b, a);
  sync(a, b);
  expect(read().decorations[0].x).toBe(61);
  manager.undo();
  expect(read().decorations[0].x).toBe(60);
  for (const expected of [90, 60, 90]) {
    if (expected === 90) manager.undo();
    else manager.redo();
    sync(a, b);
    const restored = new Y.Doc();
    sync(b, restored);
    for (const doc of [a, b, restored]) {
      const roots = getRoleYRoots(doc);
      expect(roots.meta.get('name')).toBe(String(expected));
      expect(roots.decorations.get('shared')?.get('x')).toBe(expected);
      expect(yDocToRoleDocument(doc).headLayer.rotation).toBe(expected);
      expect(yDocToRoleDocument(doc)).toEqual(read());
    }
    restored.destroy();
  }
  a.destroy();
  b.destroy();
});

it('does not replace a newer remote field when undoing a different local field', () => {
  const { a, b, read, manager } = pair();
  const base = read();
  applyRoleDiffToYDoc(a, base, { ...base, name: 'local', headLayer: { ...base.headLayer, x: 10 } });
  sync(a, b);
  const latest = yDocToRoleDocument(b);
  applyRoleDiffToYDoc(b, latest, { ...latest, name: 'remote' });
  sync(b, a);
  manager.undo();
  expect(read().name).toBe('remote');
  expect(read().headLayer.x).toBe(base.headLayer.x);
  a.destroy();
  b.destroy();
});

it('consumes one history slot when a remote edit supersedes a local change', () => {
  const { a, b, read, manager } = pair();
  const base = read();
  applyRoleDiffToYDoc(a, base, { ...base, headLayer: { ...base.headLayer, x: 31 } });
  const moved = read();
  applyRoleDiffToYDoc(a, moved, { ...moved, name: 'local' });
  sync(a, b);
  const latest = yDocToRoleDocument(b);
  applyRoleDiffToYDoc(b, latest, { ...latest, name: 'remote' });
  sync(b, a);
  expect(applyRoleDiffToYDoc(a, read(), { ...read() })).toBe(false);
  expect(manager.undoStack).toHaveLength(2);
  manager.undo();
  expect(read().name).toBe('remote');
  expect(read().headLayer.x).toBe(31);
  manager.undo();
  expect(read().headLayer.x).toBe(0);
  manager.redo();
  manager.redo();
  expect(read().headLayer.x).toBe(31);
  expect(read().name).toBe('remote');
  a.destroy();
  b.destroy();
});

it('keeps a superseded edit as a no-op between two redo actions', () => {
  const { a, b, read, manager } = pair();
  try {
    const move = (doc: Y.Doc, dx: number, dy: number) => {
      const before = yDocToRoleDocument(doc);
      applyRoleDiffToYDoc(doc, before, applyTranslateDelta(before, ['shared'], dx, dy));
    };
    move(a, 1, 0);
    move(a, 0, 1);
    const before = read();
    applyRoleDiffToYDoc(a, before, { ...before, name: 'later local edit' });
    sync(a, b);
    move(b, 0, 2);
    sync(b, a);
    const remoteY = read().decorations[0].y;

    manager.undo();
    manager.undo();
    manager.undo();
    expect(read().decorations[0]).toMatchObject({ x: 42, y: remoteY });
    manager.redo();
    expect(read().decorations[0].x).toBe(43);
    manager.redo();
    expect(read().name).toBe('seed');
    expect(read().decorations[0].y).toBe(remoteY);
    manager.redo();
    expect(read().name).toBe('later local edit');
  } finally {
    a.destroy();
    b.destroy();
  }
});

it('keeps the original coordinate when a relay has garbage-collected the competing write', () => {
  const { a, b, read, manager } = pair();
  const relay = new Y.Doc();
  for (const doc of [a, b]) {
    const before = yDocToRoleDocument(doc);
    applyRoleDiffToYDoc(doc, before, applyTranslateDelta(before, ['shared'], doc === a ? 1 : 2, 0));
    sync(doc, relay);
  }
  sync(relay, a);
  manager.undo();
  sync(a, b);
  expect(read().decorations[0].x).toBe(42);
  expect(yDocToRoleDocument(b)).toEqual(read());
  a.destroy();
  b.destroy();
  relay.destroy();
});

it.each([false, true])('selects one whole concurrent import and isolates undo (prior import: %s)', prior => {
  const { a, b, read, manager } = pair();
  if (prior) {
    replaceYDocFromRole(a, role('older', 15));
    sync(a, b);
  }
  const stale = read();
  const left = role('left', 30),
    right = role('right', 77);
  const remote = createRoleUndoManager(b);
  replaceYDocFromRole(a, left);
  replaceYDocFromRole(b, right);
  const aUpdate = Y.encodeStateAsUpdate(a),
    bUpdate = Y.encodeStateAsUpdate(b);
  Y.applyUpdate(a, bUpdate);
  Y.applyUpdate(b, aUpdate);
  const restored = new Y.Doc();
  Y.applyUpdate(restored, Y.mergeUpdates([bUpdate, aUpdate, bUpdate]));
  expect(read()).toEqual(left);
  expect(yDocToRoleDocument(b)).toEqual(left);
  expect(yDocToRoleDocument(restored)).toEqual(left);
  expect(applyRoleDiffToYDoc(a, stale, applyTranslateDelta(stale, ['shared'], 20, 0))).toBe(false);
  manager.undo();
  sync(a, b);
  expect(read()).toEqual(right);
  expect(yDocToRoleDocument(b)).toEqual(right);
  manager.redo();
  sync(a, b);
  expect(yDocToRoleDocument(b)).toEqual(left);
  remote.undo();
  sync(b, a);
  expect(read()).toEqual(left);
  expect(yDocToRoleDocument(b)).toEqual(left);
  a.destroy();
  b.destroy();
  restored.destroy();
});

it('restores each complete version across sequential import, edit, undo and redo', () => {
  const { a, b, read, manager } = pair();
  const base = read();
  const first = role('first', 4),
    second = role('second', 9);
  replaceYDocFromRole(a, first);
  const edited = applyTranslateDelta(read(), ['shared'], 5, 0);
  applyRoleDiffToYDoc(a, first, edited);
  replaceYDocFromRole(a, second);
  for (const expected of [edited, first, base]) {
    manager.undo();
    sync(a, b);
    expect(read()).toEqual(expected);
    expect(yDocToRoleDocument(b)).toEqual(expected);
  }
  for (const expected of [first, edited, second]) {
    manager.redo();
    expect(read()).toEqual(expected);
  }
  a.destroy();
  b.destroy();
});

it('preserves txId across undo/redo roundtrips, skips missing tokens, and syncs pruning', () => {
  const { a, read, manager } = pair();
  const base = read();

  manager.beginTaggedTransaction('tx-1');
  const step1 = applyTranslateDelta(base, ['shared'], 10, 0);
  applyRoleDiffToYDoc(a, base, step1);
  manager.stopCapturing();
  manager.endTaggedTransaction();

  manager.beginTaggedTransaction('tx-2');
  const step2 = applyTranslateDelta(step1, ['shared'], 5, 0);
  applyRoleDiffToYDoc(a, step1, step2);
  manager.stopCapturing();
  manager.endTaggedTransaction();

  // Missing token never jams or pops an unrelated transaction
  expect(manager.undoByTxId('tx-nonexistent')).toBe('missing');
  expect(read().decorations[0].x).toBe(57);

  // Exact txId roundtrip: undo -> redo -> undo preserves txId metadata
  expect(manager.undoByTxId('tx-2')).toBe('applied');
  expect(read().decorations[0].x).toBe(52);
  expect(manager.redoByTxId('tx-2')).toBe('applied');
  expect(read().decorations[0].x).toBe(57);
  expect(manager.undoByTxId('tx-2')).toBe('applied');
  expect(read().decorations[0].x).toBe(52);

  // clearRedoStack removes tx-2 from redoStack
  manager.clearRedoStack();
  expect(manager.redoByTxId('tx-2')).toBe('missing');

  // reconcileStacks removes evicted transactions from both undoStack and redoStack
  manager.reconcileStacks(new Set(), new Set());
  expect(manager.undoByTxId('tx-1')).toBe('missing');
  a.destroy();
});

it('remembers losing visibility writes across a long intent history and two remote authors', () => {
  const docs = [100, 200, 201, 300].map(clientID => {
    const doc = new Y.Doc({ gc: false });
    doc.clientID = clientID;
    return doc;
  });
  const [seed, left, right, local] = docs;
  try {
    const ids = Array.from({ length: 80 }, (_, i) => 'visibility-' + i);
    replaceYDocFromRole(
      seed,
      makeRoleDocument({
        decorations: ids.map(id => makeDecorationLayer(id, { visible: false }))
      })
    );
    seed.transact(() => {
      for (let i = 0; i < 1000; i++) recordUngroupIntent(seed, 'prior-' + i, Y.getState(seed.store, seed.clientID));
    });
    for (const doc of [left, right, local]) sync(seed, doc);
    const manager = createRoleUndoManager(local);
    try {
      function writeVisibility(doc: Y.Doc, subset: string[], visible: boolean) {
        const { decorations } = getRoleYRoots(doc);
        for (const id of subset) {
          const entity = decorations.get(id);
          if (!entity) throw new Error('Missing test decoration');
          entity.set('visible', visible);
        }
      }
      local.transact(() => writeVisibility(local, ids, false), LOCAL_YJS_ORIGIN);
      for (const [i, peer] of [left, right].entries()) {
        peer.transact(() => {
          const start = Y.getState(peer.store, peer.clientID);
          writeVisibility(
            peer,
            ids.filter((_, j) => j % 2 === i),
            true
          );
          recordUngroupIntent(peer, 'reveal-' + i, start);
          recordUngroupIntent(peer, 'overlapping-' + i, start);
        });
      }
      sync(left, right);
      sync(right, local); // both authors in one remote transaction
      expect(yDocToRoleDocument(local).decorations.every(layer => !layer.visible)).toBe(true);
      expect(manager.undoStack).toHaveLength(1);
      manager.undo();
      expect(yDocToRoleDocument(local).decorations.every(layer => layer.visible)).toBe(true);
      manager.redo();
      expect(yDocToRoleDocument(local).decorations.every(layer => !layer.visible)).toBe(true);
      sync(local, left);
      sync(local, right);
      expect(yDocToRoleDocument(left)).toEqual(yDocToRoleDocument(local));
      expect(yDocToRoleDocument(right)).toEqual(yDocToRoleDocument(local));
    } finally {
      manager.destroy();
    }
  } finally {
    for (const doc of docs) doc.destroy();
  }
});

it('keeps only the intended move in history when splitting many tied order keys from several authors', () => {
  const seed = new Y.Doc();
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  seed.clientID = 100;
  doc.clientID = 200;
  const ids = Array.from({ length: 102 }, (_, i) => 'tied-' + String(i).padStart(3, '0'));
  replaceYDocFromRole(
    seed,
    makeRoleDocument({
      decorations: ids.map(id => makeDecorationLayer(id)),
      layerOrder: [...ids, 'head']
    })
  );
  const tiedKey = getRoleYRoots(seed).decorations.get(ids[1])?.get('orderKey');
  // Each independent author's separated writes produce different deletion
  // intervals when an insertion later splits the tied key run.
  const authors = Array.from({ length: 5 }, (_, i) => {
    const author = new Y.Doc();
    author.clientID = 1000 + i;
    Y.applyUpdate(author, Y.encodeStateAsUpdate(seed));
    return author;
  });
  const seedVector = Y.encodeStateVector(seed);
  for (const [index, author] of authors.entries()) {
    const layers = getRoleYRoots(author).decorations;
    author.transact(() => {
      for (const [i, id] of ids.slice(1, -1).entries()) {
        if (i % authors.length !== index) continue;
        const layer = layers.get(id);
        layer?.set('orderKey', tiedKey);
        layer?.set('x', index + 1);
      }
    });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(author, seedVector));
  }
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed));
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const undo = createRoleUndoManager(doc);
  try {
    const before = yDocToRoleDocument(doc);
    const moved = ids.at(-1) ?? '';
    const order = before.layerOrder.filter(id => id !== moved);
    order.splice(2, 0, moved);
    expect(applyRoleDiffToYDoc(doc, before, { ...before, layerOrder: order })).toBe(true);
    const stack = undo.undoStack[0];
    expect(stack).toBeDefined();
    const retained = [...stack.insertions.clients.values()].reduce((n, ranges) => n + ranges.reduce((sum, range) => sum + range.len, 0), 0);
    // The 99 maintenance keys and their markers are not undoable actions.
    expect(retained).toBeLessThanOrEqual(2);
    sync(doc, peer);
    expect(yDocToRoleDocument(peer).layerOrder).toEqual(order);
    undo.undo();
    sync(doc, peer);
    expect(yDocToRoleDocument(peer).layerOrder).toEqual(before.layerOrder);
    expect(yDocToRoleDocument(peer).decorations.map(d => d.x)).toEqual(before.decorations.map(d => d.x));
    undo.redo();
    sync(doc, peer);
    expect(yDocToRoleDocument(peer).layerOrder).toEqual(order);
  } finally {
    undo.destroy();
    for (const author of authors) author.destroy();
    seed.destroy();
    doc.destroy();
    peer.destroy();
  }
});

it.each(['standard', 'slots', 'compact'] as const)('undoes nested generated-group replacements without undoing a peer rename (%s)', mode => {
  for (const count of [1, 3]) {
    const a = new Y.Doc();
    const b = new Y.Doc();
    const late = new Y.Doc();
    if (mode !== 'standard') {
      for (const doc of [a, b, late]) enablePlacementSlots(doc, mode === 'compact');
    }
    const layer = (id: string) => ({ type: 'layer' as const, id });
    const child = { type: 'group' as const, id: 'generated' };
    replaceYDocFromRole(
      a,
      makeRoleDocument({
        decorations: ['left', 'old-a', 'old-b', 'right'].map(id => makeDecorationLayer(id, { visible: false })),
        groups: [
          makeDecorationGroup('outer', {
            visible: false,
            members: [layer('left'), child, layer('right')]
          }),
          makeDecorationGroup('generated', {
            visible: false,
            members: [layer('old-a'), layer('old-b')]
          })
        ]
      })
    );
    sync(a, b);
    const read = createRoleProjection(a);
    const manager = createRoleUndoManager(a);
    const before = read();
    const replacement = replaceDecorationGroupBatchIntoRole(
      before,
      'generated',
      Array.from({ length: count }, (_, i) => makeDecorationLayer('new-' + i)),
      'Regenerated',
      DEFAULT_INSERT_SETTINGS
    )!;
    expect(applyRoleDiffToYDoc(a, before, replacement.role)).toBe(true);
    sync(a, b);
    const remote = yDocToRoleDocument(b);
    expect(remote.groups.find(g => g.id === 'outer')?.members).toEqual(replacement.role.groups.find(g => g.id === 'outer')?.members);
    expect(remote.decorations.every(item => !item.visible)).toBe(true);
    expect(
      applyRoleDiffToYDoc(b, remote, {
        ...remote,
        groups: remote.groups.map(g => (g.id === 'outer' ? { ...g, name: 'Peer renamed' } : g))
      })
    ).toBe(true);
    sync(b, a);
    const after = read();
    manager.undo();
    sync(a, b);
    expect(read().groups.find(g => g.id === 'outer')).toMatchObject({
      name: 'Peer renamed',
      members: before.groups.find(g => g.id === 'outer')!.members
    });
    expect(read().decorations).toEqual(before.decorations);
    expect(yDocToRoleDocument(b)).toEqual(read());
    manager.redo();
    sync(a, b);
    expect(read().groups).toEqual(after.groups);
    expect(read().decorations).toEqual(after.decorations);
    sync(a, late);
    expect(yDocToRoleDocument(late)).toEqual(read());
    manager.destroy();
    for (const doc of [a, b, late]) doc.destroy();
  }
});
