import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { roleWithUngrouped } from '../editor/editorGroupMutations';
import { rememberDraggedLayer, rememberExplicitUngroup } from '../editor/ungroupCommandIntent';
import { createRoleProjection } from './role-yjs/projection';
import { createRoleUndoManager } from './roleUndo';
import { applyRoleDiffToYDoc, yDocToRoleDocument as read, replaceYDocFromRole } from './roleYjsSchema';
import { recordUngroupIntent } from './ungroupIntent';

const layer = (id: string) => ({ type: 'layer' as const, id });
const group = (id: string) => ({ type: 'group' as const, id });
const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
const membersOf = (doc: Y.Doc, id: string) =>
  read(doc)
    .groups?.find(entry => entry.id === id)
    ?.members.map(member => member.id);
const ownerOf = (doc: Y.Doc, id: string) => read(doc).groups?.find(entry => entry.members.some(member => member.type === 'layer' && member.id === id))?.id;

function fixture(nested: boolean, hidden = false, streamed = false, reverse = false, extraGroup = false) {
  const docs = [100, reverse ? 102 : 101, reverse ? 101 : 102, 103, 104].map(clientID => {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    return doc;
  });
  const [seed, a, b, relay, viewer] = docs;
  replaceYDocFromRole(
    seed,
    makeRoleDocument({
      decorations: ['x', 'y', 'z', 'h', ...(extraGroup ? ['d1', 'd2'] : [])].map(id => makeDecorationLayer(id, { visible: !hidden || id !== 'x' })),
      groups: [
        ...(nested ? [makeDecorationGroup('P', { members: [group('S'), layer('h')] })] : []),
        makeDecorationGroup('S', { members: [layer('x'), layer('y'), layer('z')] }),
        ...(extraGroup ? [makeDecorationGroup('D', { members: [layer('d1'), layer('d2')] })] : [])
      ]
    })
  );
  for (const doc of [a, b, relay, viewer]) sync(seed, doc);
  const undo = [createRoleUndoManager(a), createRoleUndoManager(b)];
  function exchange() {
    for (const doc of [a, b]) {
      sync(doc, relay);
      if (streamed) sync(relay, doc === a ? b : a);
    }
    for (const doc of [a, b, viewer]) sync(relay, doc);
  }
  for (const doc of [a, b]) {
    const before = read(doc);
    expect(applyRoleDiffToYDoc(doc, before, rememberExplicitUngroup(roleWithUngrouped(before, 'S'), 'S'))).toBe(true);
  }
  exchange();
  return {
    relay,
    viewer,
    undo,
    exchange,
    close() {
      for (const manager of undo) manager.destroy();
      for (const doc of docs) doc.destroy();
    }
  };
}

it.each([
  { nested: false, parallel: false },
  { nested: false, parallel: true },
  { nested: true, parallel: false },
  { nested: true, parallel: true }
])('combines two explicit Ungroup Undos and supports either Redo ($nested, $parallel)', ({ nested, parallel }) => {
  const { viewer, undo, exchange, close } = fixture(nested);
  try {
    expect(membersOf(viewer, 'S')).toBeUndefined();
    undo[0].undo();
    if (!parallel) {
      exchange();
      expect(membersOf(viewer, 'S')).toBeUndefined();
    }
    undo[1].undo();
    exchange();
    function expectRestored() {
      expect(membersOf(viewer, 'S')).toEqual(['x', 'y', 'z']);
      if (nested) expect(membersOf(viewer, 'P')).toEqual(['S', 'h']);
    }
    expectRestored();
    for (const manager of undo) {
      manager.redo();
      exchange();
      expect(membersOf(viewer, 'S')).toBeUndefined();
      if (nested) expect(membersOf(viewer, 'P')).toEqual(['x', 'y', 'z', 'h']);
      manager.undo();
      exchange();
      expectRestored();
    }
  } finally {
    close();
  }
});

it.each([false, true])('preserves a late explicit root drop and allows a fresh placement (parallel=%s)', parallel => {
  const { relay, viewer, undo, exchange, close } = fixture(true);
  const third = new Y.Doc();
  const fresh = new Y.Doc();
  third.clientID = 108;
  try {
    sync(viewer, third);
    const before = read(third);
    expect(
      applyRoleDiffToYDoc(
        third,
        before,
        rememberDraggedLayer(
          {
            ...before,
            groups: before.groups?.map(entry => ({
              ...entry,
              members: entry.members.filter(member => member.id !== 'x')
            }))
          },
          'x'
        )
      )
    ).toBe(true);
    undo[0].undo();
    if (!parallel) exchange();
    undo[1].undo();
    exchange();
    const cached = createRoleProjection(viewer);
    expect(
      cached()
        .groups?.find(entry => entry.id === 'S')
        ?.members.map(member => member.id)
    ).toEqual(['x', 'y', 'z']);
    sync(third, relay);
    exchange();
    sync(relay, fresh);
    expect(membersOf(fresh, 'P')).toEqual(['S', 'h']);
    expect(membersOf(fresh, 'S')).toEqual(['y', 'z']);
    expect(ownerOf(fresh, 'x')).toBeUndefined();
    expect(
      cached()
        .groups?.find(entry => entry.id === 'S')
        ?.members.map(member => member.id)
    ).toEqual(['y', 'z']);
    const restored = read(viewer);
    expect(
      applyRoleDiffToYDoc(
        viewer,
        restored,
        rememberDraggedLayer(
          {
            ...restored,
            groups: restored.groups?.map(entry => (entry.id === 'S' ? { ...entry, members: [layer('x'), ...entry.members] } : entry))
          },
          'x'
        )
      )
    ).toBe(true);
    sync(viewer, relay);
    sync(relay, fresh);
    expect(ownerOf(fresh, 'x')).toBe('S');
  } finally {
    fresh.destroy();
    third.destroy();
    close();
  }
});

it.each(
  [false, true].flatMap(nested =>
    [false, true].flatMap(parallel =>
      [false, true].flatMap(peerChanged =>
        [false, true].flatMap(streamed => [false, true].map(reverse => ({ nested, parallel, peerChanged, streamed, reverse })))
      )
    )
  )
)(
  'replays only original visibility changes ($nested, $parallel, $peerChanged, $streamed, $reverse)',
  ({ nested, parallel, peerChanged, streamed, reverse }) => {
    const { relay, viewer, undo, exchange, close } = fixture(nested, true, streamed, reverse);
    const cached = createRoleProjection(viewer);
    const visible = (id: string) => {
      const value = read(viewer).decorations.find(layer => layer.id === id)?.visible;
      expect(cached().decorations.find(layer => layer.id === id)?.visible).toBe(value);
      return value;
    };
    const change = (id: string, value: boolean) => {
      const before = read(viewer);
      expect(
        applyRoleDiffToYDoc(viewer, before, {
          ...before,
          decorations: before.decorations.map(layer => (layer.id === id ? { ...layer, visible: value } : layer))
        })
      ).toBe(true);
      sync(viewer, relay);
      exchange();
    };
    try {
      expect(visible('x')).toBe(true);
      undo[0].undo();
      if (!parallel) {
        exchange();
        expect(visible('x')).toBe(true);
      }
      undo[1].undo();
      exchange();
      expect(membersOf(viewer, 'S')).toEqual(['x', 'y', 'z']);
      expect(visible('x')).toBe(false);
      change('y', false); // another author's independent hide
      if (peerChanged) {
        change('x', true);
        change('x', false); // a later write with the same value is still a new action
      }
      for (const manager of undo) {
        manager.redo();
        exchange();
        expect(membersOf(viewer, 'S')).toBeUndefined();
        if (nested) expect(membersOf(viewer, 'P')).toEqual(['x', 'y', 'z', 'h']);
        expect(visible('x')).toBe(!peerChanged);
        expect(visible('y')).toBe(false);
        manager.undo();
        exchange();
        expect(membersOf(viewer, 'S')).toEqual(['x', 'y', 'z']);
        if (nested) expect(membersOf(viewer, 'P')).toEqual(['S', 'h']);
        expect(visible('x')).toBe(false);
        expect(visible('y')).toBe(false);
      }
    } finally {
      close();
    }
  }
);

it.each(
  [undefined, 'D'].flatMap(destination =>
    [false, true].flatMap(revertMove => [false, true].flatMap(streamed => [false, true].map(delayed => ({ destination, revertMove, streamed, delayed }))))
  )
)('preserves moves from a latent parent ($destination, $revertMove, $streamed, $delayed)', ({ destination, revertMove, streamed, delayed }) => {
  const { relay, viewer, undo, exchange, close } = fixture(true, false, streamed, true, true);
  const late = new Y.Doc();
  const thirdUndo = createRoleUndoManager(viewer);
  try {
    undo[0].undo();
    exchange();
    expect(membersOf(viewer, 'P')).toEqual(['x', 'y', 'z', 'h']);
    expect(membersOf(viewer, 'S')).toBeUndefined();
    const before = read(viewer);
    expect(
      applyRoleDiffToYDoc(
        viewer,
        before,
        rememberDraggedLayer(
          {
            ...before,
            groups: before.groups?.map(entry => ({
              ...entry,
              members: [...entry.members.filter(member => member.id !== 'x'), ...(entry.id === destination ? [layer('x')] : [])]
            }))
          },
          'x'
        )
      )
    ).toBe(true);
    if (!delayed) {
      sync(viewer, relay);
      exchange();
    }
    expect(ownerOf(viewer, 'x')).toBe(destination);
    if (revertMove) {
      thirdUndo.undo();
      if (!delayed) {
        sync(viewer, relay);
        exchange();
      }
      expect(ownerOf(viewer, 'x')).toBe('P');
    }
    undo[1].undo();
    if (delayed) {
      exchange();
      sync(viewer, relay);
    }
    exchange();
    sync(relay, late);
    expect(ownerOf(late, 'x')).toBe(revertMove ? 'S' : destination);
    expect(membersOf(late, 'P')).toEqual(['S', 'h']);
    expect(membersOf(late, 'S')).toEqual(revertMove ? ['x', 'y', 'z'] : ['y', 'z']);
    expect(read(late)).toEqual(read(viewer));
  } finally {
    thirdUndo.destroy();
    late.destroy();
    close();
  }
});

it('preserves batch visibility through concurrent Ungroup Undo and Redo with a long intent history', () => {
  const docs = [190, 191, 192, 193].map(clientID => {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    return doc;
  });
  const [seed, a, b, viewer] = docs;
  const ids = Array.from({ length: 80 }, (_, i) => 'hidden-' + i);
  replaceYDocFromRole(
    seed,
    makeRoleDocument({
      decorations: ids.map(id => makeDecorationLayer(id, { visible: false })),
      groups: [makeDecorationGroup('S', { members: ids.map(layer) })]
    })
  );
  seed.transact(() => {
    for (let i = 0; i < 1000; i++) recordUngroupIntent(seed, 'prior-' + i, Y.getState(seed.store, seed.clientID));
  });
  for (const doc of [a, b, viewer]) sync(seed, doc);
  const managers = [createRoleUndoManager(a), createRoleUndoManager(b)];
  const exchange = () => {
    sync(a, viewer);
    sync(b, viewer);
    sync(viewer, a);
    sync(viewer, b);
  };
  const expectState = (groupExists: boolean, visible: boolean) => {
    for (const doc of [a, b, viewer]) {
      expect(membersOf(doc, 'S')).toEqual(groupExists ? ids : undefined);
      expect(read(doc).decorations.every(entry => entry.visible === visible)).toBe(true);
    }
  };
  try {
    for (const doc of [a, b]) {
      const before = read(doc);
      expect(applyRoleDiffToYDoc(doc, before, rememberExplicitUngroup(roleWithUngrouped(before, 'S'), 'S'))).toBe(true);
    }
    exchange();
    expectState(false, true);
    managers[0].undo();
    exchange();
    expectState(false, true);
    managers[1].undo();
    exchange();
    expectState(true, false);
    for (const manager of managers) {
      manager.redo();
      exchange();
      expectState(false, true);
      manager.undo();
      exchange();
      expectState(true, false);
    }
  } finally {
    for (const manager of managers) manager.destroy();
    for (const doc of docs) doc.destroy();
  }
});

it.each([0, 100])('restores a large nested group without reclaiming peer moves during a long intent history (%i unrelated groups)', unrelated => {
  const docs = [260, 261, 262, 263, 264].map(clientID => {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    return doc;
  });
  const [seed, a, b, viewer, fresh] = docs;
  const ids = Array.from({ length: 80 }, (_, i) => 'nested-' + i);
  const extras = Array.from({ length: unrelated * 2 }, (_, i) => 'unrelated-' + i);
  replaceYDocFromRole(
    seed,
    makeRoleDocument({
      decorations: [...ids, 'h', 'd1', 'd2', ...extras].map(id => makeDecorationLayer(id)),
      groups: [
        makeDecorationGroup('P', { members: [group('S'), layer('h')] }),
        makeDecorationGroup('S', { members: ids.map(layer) }),
        makeDecorationGroup('D', { members: [layer('d1'), layer('d2')] }),
        ...Array.from({ length: unrelated }, (_, i) => makeDecorationGroup('other-' + i, { members: [layer(extras[i * 2]), layer(extras[i * 2 + 1])] }))
      ]
    })
  );
  seed.transact(() => {
    for (let i = 0; i < 1000; i++) recordUngroupIntent(seed, 'prior-' + i, Y.getState(seed.store, seed.clientID));
  });
  for (const doc of [a, b, viewer]) sync(seed, doc);
  const managers = [createRoleUndoManager(a), createRoleUndoManager(b)];
  const exchange = () => {
    sync(a, viewer);
    sync(b, viewer);
    sync(viewer, a);
    sync(viewer, b);
  };
  try {
    for (const doc of [a, b]) {
      const before = read(doc);
      expect(applyRoleDiffToYDoc(doc, before, rememberExplicitUngroup(roleWithUngrouped(before, 'S'), 'S'))).toBe(true);
    }
    exchange();
    managers[0].undo();
    exchange();
    expect(membersOf(viewer, 'S')).toBeUndefined();
    expect(membersOf(viewer, 'P')).toEqual([...ids, 'h']);
    for (const [id, destination] of [
      [ids[0], undefined],
      [ids[1], 'D']
    ] as const) {
      const before = read(viewer);
      expect(
        applyRoleDiffToYDoc(
          viewer,
          before,
          rememberDraggedLayer(
            {
              ...before,
              groups: before.groups?.map(entry => ({
                ...entry,
                members: [...entry.members.filter(member => member.id !== id), ...(entry.id === destination ? [layer(id)] : [])]
              }))
            },
            id
          )
        )
      ).toBe(true);
    }
    exchange();
    managers[1].undo();
    exchange();
    sync(viewer, fresh);
    for (const doc of [a, b, viewer, fresh]) {
      expect(membersOf(doc, 'P')).toEqual(['S', 'h']);
      expect(membersOf(doc, 'S')).toEqual(ids.slice(2));
      expect(ownerOf(doc, ids[0])).toBeUndefined();
      expect(ownerOf(doc, ids[1])).toBe('D');
      for (let i = 0; i < unrelated; i++) {
        expect(membersOf(doc, 'other-' + i)).toEqual([extras[i * 2], extras[i * 2 + 1]]);
      }
      expect(read(doc)).toEqual(read(viewer));
    }
  } finally {
    for (const manager of managers) manager.destroy();
    for (const doc of docs) doc.destroy();
  }
});
