import { applyTranslateDelta, applyDecorationTransformTarget } from '../editor/editorTransformUtils';
import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import {
  createRoleProjection,
  applyRoleDiffToYDoc,
  applyRolePatchToYDoc,
  getRoleYRoots,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole,
  retainYjsDecorationIds,
  yDocToRoleDocument
} from './roleYjsSchema';
import { createRoleTransactionDraft } from '../editor/roleTransactionDraft';

describe('Yjs role document schema', () => {
  it('round-trips a full RoleDocument with HEAD position, decorations, and nested groups', () => {
    const doc = new Y.Doc();
    const initial = makeRoleDocument({
      name: 'Collab Hero',
      camp: 'royal',
      gender: 'female',
      positionRange: 120,
      headLayer: { x: 4, y: -6, scaleX: 1.2, scaleY: 1.2, rotation: 15, visible: true, opacity: 0.9 },
      decorations: [
        makeDecorationLayer('d1', { x: 10, y: 20, rotation: 45 }),
        makeDecorationLayer('d2', { x: -5, y: 12, visible: false }),
        makeDecorationLayer('d3', { scaleX: 1.5, scaleY: 0.8 })
      ],
      layerOrder: ['d1', HEAD_LAYER_ID, 'd2', 'd3'],
      groups: [
        makeDecorationGroup('g-child', {
          name: 'Inner',
          members: [{ type: 'layer', id: 'd2' }, { type: 'layer', id: 'd3' }]
        }),
        makeDecorationGroup('g-parent', {
          name: 'Outer',
          members: [{ type: 'layer', id: 'd1' }, { type: 'group', id: 'g-child' }]
        })
      ]
    });

    replaceYDocFromRole(doc, initial);
    const restored = yDocToRoleDocument(doc);

    expect(restored.name).toBe('Collab Hero');
    expect(restored.camp).toBe('royal');
    expect(restored.gender).toBe('female');
    expect(restored.positionRange).toBe(120);
    expect(restored.headLayer).toEqual(initial.headLayer);
    expect(restored.layerOrder).toEqual(['d1', HEAD_LAYER_ID, 'd2', 'd3']);
    expect(restored.decorations).toEqual(initial.decorations);
    expect(restored.groups).toEqual(initial.groups);
  });

  it('uses LIS minimal-move so dragging 1 of 200 layers mutates only 1 orderKey', () => {
    const doc = new Y.Doc();
    const decos = Array.from({ length: 200 }, (_, i) => makeDecorationLayer(`d-${i}`));
    const initial = makeRoleDocument({
      decorations: decos,
      layerOrder: [...decos.map((d) => d.id), HEAD_LAYER_ID]
    });
    replaceYDocFromRole(doc, initial);

    const movedOrder = ['d-199', ...decos.slice(0, 199).map((d) => d.id), HEAD_LAYER_ID];
    const next = {
      ...initial,
      layerOrder: movedOrder,
      decorations: [decos[199], ...decos.slice(0, 199)]
    };

    const { decorations } = getRoleYRoots(doc);
    let orderKeyWrites = 0;
    decorations.observeDeep((events) => {
      for (const event of events) {
        if (event.target !== decorations && event.changes.keys.has('orderKey')) {
          orderKeyWrites += 1;
        }
      }
    });

    expect(applyRoleDiffToYDoc(doc, initial, next, LOCAL_YJS_ORIGIN)).toBe(true);
    expect(orderKeyWrites).toBe(1);
    expect(yDocToRoleDocument(doc).layerOrder).toEqual(movedOrder);
  });

  it('converges deterministically under concurrent edits and isolates Y.UndoManager per peer', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const base = makeRoleDocument({
      decorations: [makeDecorationLayer('d1', { x: 0, visible: true }), makeDecorationLayer('d2', { x: 5 })],
      layerOrder: ['d1', HEAD_LAYER_ID, 'd2']
    });
    replaceYDocFromRole(docA, base, 'init');
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote');

    const rootsA = getRoleYRoots(docA);
    const undoA = new Y.UndoManager([rootsA.meta, rootsA.decorations, rootsA.groups], {
      trackedOrigins: new Set([LOCAL_YJS_ORIGIN]),
      captureTimeout: 0
    });

    // Peer A moves d1.x = 42 and adds dA at top (offline/concurrent)
    const beforeA = yDocToRoleDocument(docA);
    const afterA = {
      ...beforeA,
      decorations: [makeDecorationLayer('dA', { x: 100 }), { ...beforeA.decorations[0], x: 42 }, beforeA.decorations[1]],
      layerOrder: ['dA', 'd1', HEAD_LAYER_ID, 'd2']
    };
    applyRoleDiffToYDoc(docA, beforeA, afterA, LOCAL_YJS_ORIGIN);
    undoA.stopCapturing();

    // Peer B toggles d1.visible = false and adds dB at bottom concurrently
    const beforeB = yDocToRoleDocument(docB);
    const afterB = {
      ...beforeB,
      decorations: [{ ...beforeB.decorations[0], visible: false }, beforeB.decorations[1], makeDecorationLayer('dB', { y: -15 })],
      layerOrder: ['d1', HEAD_LAYER_ID, 'd2', 'dB']
    };
    applyRoleDiffToYDoc(docB, beforeB, afterB, LOCAL_YJS_ORIGIN);

    // Exchange updates
    const updateA = Y.encodeStateAsUpdate(docA);
    const updateB = Y.encodeStateAsUpdate(docB);
    Y.applyUpdate(docA, updateB, 'remote');
    Y.applyUpdate(docB, updateA, 'remote');

    const mergedA = yDocToRoleDocument(docA);
    const mergedB = yDocToRoleDocument(docB);
    expect(mergedA.layerOrder).toEqual(mergedB.layerOrder);
    expect(mergedA.decorations).toEqual(mergedB.decorations);
    // Field-level LWW merge on d1: A's x=42 and B's visible=false both survived!
    const d1 = mergedA.decorations.find((d) => d.id === 'd1')!;
    expect(d1.x).toBe(42);
    expect(d1.visible).toBe(false);
    expect(mergedA.layerOrder).toEqual(['dA', 'd1', HEAD_LAYER_ID, 'd2', 'dB']);

    // Peer A presses Undo: ONLY A's edit (dA + d1.x) is reverted; B's edit (dB + d1.visible=false) stays!
    undoA.undo();
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote');

    const afterUndoA = yDocToRoleDocument(docA);
    const afterUndoB = yDocToRoleDocument(docB);
    expect(afterUndoA.layerOrder).toEqual(['d1', HEAD_LAYER_ID, 'd2', 'dB']);
    expect(afterUndoB.layerOrder).toEqual(['d1', HEAD_LAYER_ID, 'd2', 'dB']);
    const d1AfterUndo = afterUndoA.decorations.find((d) => d.id === 'd1')!;
    expect(d1AfterUndo.x).toBe(0);
    expect(d1AfterUndo.visible).toBe(false);
  });
});

describe('incremental collaboration transforms', () => {
  it.each([true, false])('preserves remote deletes and order across stale rename (delete first: %s)', deleteFirst => {
    const local = new Y.Doc();
    const remote = new Y.Doc();
    replaceYDocFromRole(local, makeRoleDocument({
      decorations: ['a', 'b', 'c', 'aa', 'bb', 'cc'].map(id => makeDecorationLayer(id)),
      groups: ['a', 'b', 'c'].map(id => makeDecorationGroup('g-' + id, {
        members: [{ type: 'layer', id }, { type: 'layer', id: id + id }]
      }))
    }));
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    const stale = yDocToRoleDocument(local);
    const updates: Uint8Array[] = [];
    remote.on('update', update => updates.push(update));
    const roots = getRoleYRoots(remote);
    remote.transact(() => {
      roots.decorations.delete('a');
      roots.groups.delete('g-a');
    });
    const remaining = yDocToRoleDocument(remote);
    applyRoleDiffToYDoc(remote, remaining, {
      ...remaining, layerOrder: ['c', 'b', HEAD_LAYER_ID, 'aa', 'bb', 'cc'], groups: [...remaining.groups].reverse()
    });
    expect(updates).toHaveLength(2);
    if (!deleteFirst) updates.reverse();
    for (const update of updates) Y.applyUpdate(local, update);
    const expected = { ...yDocToRoleDocument(remote), name: 'renamed', updatedAt: stale.updatedAt };
    expect(expected.layerOrder).toEqual(['c', 'b', HEAD_LAYER_ID, 'aa', 'bb', 'cc']);
    expect(expected.groups.map(group => group.id)).toEqual(['g-c', 'g-b']);
    applyRoleDiffToYDoc(local, stale, { ...stale, name: 'renamed' });
    expect(yDocToRoleDocument(local)).toEqual(expected);
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    expect(yDocToRoleDocument(remote)).toEqual(expected);
    local.destroy();
    remote.destroy();
  });

  it('rebases membership and layer insertions on remote changes, including undo and redo', () => {
    const doc = new Y.Doc();
    const group = (ids: string) => makeDecorationGroup('g', {
      members: [...ids].map(id => ({ type: 'layer', id }))
    });
    replaceYDocFromRole(doc, makeRoleDocument({
      decorations: [...'abcde'].map(id => makeDecorationLayer(id)), groups: [group('abc')]
    }));
    const stale = yDocToRoleDocument(doc);
    const roots = getRoleYRoots(doc);
    const undo = new Y.UndoManager([roots.groups, roots.decorations], {
      trackedOrigins: new Set([LOCAL_YJS_ORIGIN])
    });
    applyRoleDiffToYDoc(doc, stale, {
      ...stale, layerOrder: [...stale.layerOrder].reverse(), groups: [group('abd')]
    }, 'remote');
    const remote = yDocToRoleDocument(doc);
    applyRoleDiffToYDoc(doc, stale, {
      ...stale, groups: [group('abce')], decorations: [...stale.decorations, makeDecorationLayer('x')],
      layerOrder: [...stale.layerOrder, 'x']
    });
    const merged = yDocToRoleDocument(doc);
    expect(merged.groups).toEqual([group('abed')]);
    expect(merged.layerOrder).toEqual(['e', 'x', 'd', 'c', 'b', 'a', HEAD_LAYER_ID]);
    undo.undo();
    expect(yDocToRoleDocument(doc)).toEqual(remote);
    undo.redo();
    expect(yDocToRoleDocument(doc)).toEqual(merged);
    doc.destroy();
  });

  it('merges three offline peers with reordered, delayed and duplicate updates', () => {
    const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
    const [a, b, c] = docs;
    replaceYDocFromRole(a, makeRoleDocument({
      decorations: [...'abcdefgh'].map(id => makeDecorationLayer(id)),
      groups: ['ab', 'cd', 'ef', 'gh'].map(pair => makeDecorationGroup(pair, {
        members: [...pair].map(id => ({ type: 'layer', id }))
      }))
    }));
    const seed = Y.encodeStateAsUpdate(a);
    const vector = Y.encodeStateVector(a);
    Y.applyUpdate(b, seed);
    Y.applyUpdate(c, seed);
    const role = yDocToRoleDocument(a);
    const [g1, g2, g3, g4] = role.groups;
    const undo = new Y.UndoManager(getRoleYRoots(a).groups, { trackedOrigins: new Set([LOCAL_YJS_ORIGIN]) });
    applyRoleDiffToYDoc(a, role, { ...role, groups: [g2, g3, g1, g4] });
    applyRoleDiffToYDoc(b, role, { ...role, groups: [g1, g4, g2, g3],
      layerOrder: [HEAD_LAYER_ID, ...'bcadefgh'] });
    applyRoleDiffToYDoc(c, role, { ...role, name: 'offline', layerOrder: [HEAD_LAYER_ID, ...'abcdhefg'] });
    const updates = docs.map(doc => Y.encodeStateAsUpdate(doc, vector));
    docs.forEach((doc, i) => {
      for (const offset of [1, 2, 1]) Y.applyUpdate(doc, updates[(i + offset) % 3]);
    });
    const merged = yDocToRoleDocument(a);
    expect(merged.groups).toEqual([g4, g2, g3, g1]);
    expect(merged.layerOrder).toEqual([HEAD_LAYER_ID, ...'bcadhefg']);
    expect(merged.name).toBe('offline');
    for (const doc of docs) expect(yDocToRoleDocument(doc)).toEqual(merged);
    undo.undo();
    expect(yDocToRoleDocument(a).groups).toEqual([g1, g4, g2, g3]);
    undo.redo();
    expect(yDocToRoleDocument(a)).toEqual(merged);
    docs.forEach(doc => doc.destroy());
  });

  it('uses a surviving successor for prefix inserts and splits a concurrent key tie locally', () => {
    const doc = new Y.Doc();
    replaceYDocFromRole(doc, makeRoleDocument({
      decorations: [...'abc'].map(id => makeDecorationLayer(id))
    }));
    const { decorations } = getRoleYRoots(doc);
    const stale = yDocToRoleDocument(doc);
    decorations.get('b')!.set('orderKey', decorations.get('a')!.get('orderKey'));
    const last = decorations.get('c')!.get('orderKey');
    applyRoleDiffToYDoc(doc, stale, {
      ...stale, decorations: [...stale.decorations, makeDecorationLayer('x'), makeDecorationLayer('y')],
      layerOrder: ['x', HEAD_LAYER_ID, 'a', 'y', 'b', 'c']
    });
    expect(yDocToRoleDocument(doc).layerOrder).toEqual(['x', HEAD_LAYER_ID, 'a', 'y', 'b', 'c']);
    expect(decorations.get('c')!.get('orderKey')).toBe(last);
    doc.destroy();
  });

  it('appends a new group after remote additions when all original groups disappeared', () => {
    const doc = new Y.Doc();
    const group = (pair: string) => makeDecorationGroup(pair, {
      members: [...pair].map(id => ({ type: 'layer', id }))
    });
    replaceYDocFromRole(doc, makeRoleDocument({
      decorations: [...'abcdef'].map(id => makeDecorationLayer(id)), groups: [group('ab')]
    }));
    const stale = yDocToRoleDocument(doc);
    applyRoleDiffToYDoc(doc, stale, { ...stale, groups: [group('ef')] }, 'remote');
    applyRoleDiffToYDoc(doc, stale, { ...stale, groups: [group('cd'), ...stale.groups] });
    expect(yDocToRoleDocument(doc).groups).toEqual([group('ef'), group('cd')]);
    doc.destroy();
  });

  it('projects metadata without replacing the layer or group arrays', () => {
    const doc = new Y.Doc();
    replaceYDocFromRole(doc, makeRoleDocument({ decorations: [makeDecorationLayer('a')] }));
    const read = createRoleProjection(doc);
    const before = read();
    applyRoleDiffToYDoc(doc, before, { ...before, name: 'new' });
    const renamed = read();
    expect(renamed.name).toBe('new');
    expect(renamed.headLayer).toBe(before.headLayer);
    applyRoleDiffToYDoc(doc, renamed, {
      ...renamed, camp: 'royal', gender: 'female', positionRange: 123,
      headLayer: { ...before.headLayer, rotation: 30 }, parts: { ...before.parts, head: 'changed' }
    });
    const next = read();
    expect(next).toEqual(yDocToRoleDocument(doc));
    expect(next.decorations).toBe(before.decorations);
    expect(next.layerOrder).toBe(before.layerOrder);
    expect(next.groups).toBe(before.groups);
    doc.destroy();
  });

  it('reads only changed decorations across edits, undo and structural fallback', () => {
    const doc = new Y.Doc();
    const read = createRoleProjection(doc);
    const decorations = [makeDecorationLayer('a'), makeDecorationLayer('b')];
    replaceYDocFromRole(doc, makeRoleDocument({ decorations }), 'seed');
    const roots = getRoleYRoots(doc);
    const undo = new Y.UndoManager([roots.meta, roots.decorations], { trackedOrigins: new Set([LOCAL_YJS_ORIGIN]) });
    const initial = read();
    const moved = applyTranslateDelta(initial, ['b'], 12.4, 4.2);
    expect(applyRoleDiffToYDoc(doc, initial, moved)).toBe(true);
    const next = read();
    expect(next).toEqual(yDocToRoleDocument(doc));
    expect(next.decorations.find(d => d.id === 'a')).toBe(initial.decorations.find(d => d.id === 'a'));
    expect(next.layerOrder).toBe(initial.layerOrder);
    const transformed = applyDecorationTransformTarget(next, [
      { id: 'b', x: 7, y: 8, rotation: 27, scaleX: 2, scaleY: 0.8 }
    ]);
    undo.stopCapturing();
    expect(applyRoleDiffToYDoc(doc, next, transformed)).toBe(true);
    expect(read()).toEqual(yDocToRoleDocument(doc));
    undo.undo();
    expect(read()).toEqual(next);
    roots.decorations.get('a')!.set('orderKey', 'zz');
    expect(read()).toEqual(yDocToRoleDocument(doc));
    roots.decorations.delete('b');
    expect(applyRoleDiffToYDoc(doc, initial, moved)).toBe(false);
    expect(read()).toEqual(yDocToRoleDocument(doc));
    doc.destroy();
  });

  it('merges a delayed transform with other local edits and remote fields', () => {
    const left = new Y.Doc(), right = new Y.Doc();
    replaceYDocFromRole(left, makeRoleDocument({ decorations: [makeDecorationLayer('a'),makeDecorationLayer('b')] }));
    Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
    const read = createRoleProjection(right);
    const base = read();
    const moved = applyTranslateDelta(base, ['a'], 1, 4);
    applyRoleDiffToYDoc(left, base, moved);
    const roots = getRoleYRoots(right);
    roots.decorations.get('a')!.set('rotation', 75);
    roots.decorations.get('b')!.set('name', 'new');
    Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
    expect(read()).toEqual(yDocToRoleDocument(right));
    expect(read().decorations.find(d => d.id === 'a')?.rotation).toBe(75);
    left.destroy();
    right.destroy();
  });
});

it('projects a remote group rename without rebuilding layers or changing membership', () => {
  const sender = new Y.Doc();
  const receiver = new Y.Doc();
  try {
    replaceYDocFromRole(sender, makeRoleDocument({
      decorations: ['a', 'b', 'c', 'd'].map(id => makeDecorationLayer(id)),
      groups: [
        makeDecorationGroup('inner', { members: [{ type: 'layer', id: 'a' }, { type: 'layer', id: 'b' }] }),
        makeDecorationGroup('outer', { members: [{ type: 'group', id: 'inner' }, { type: 'layer', id: 'c' }] })
      ]
    }));
    Y.applyUpdate(receiver, Y.encodeStateAsUpdate(sender));
    const project = createRoleProjection(receiver);
    const before = project();
    const local = yDocToRoleDocument(sender);
    const vector = Y.encodeStateVector(receiver);

    expect(applyRoleDiffToYDoc(sender, local, {
      ...local, groups: local.groups!.map(group => group.id === 'inner' ? { ...group, name: 'Renamed' } : group)
    })).toBe(true);
    Y.applyUpdate(receiver, Y.encodeStateAsUpdate(sender, vector), 'remote');
    const after = project();
    expect(after).toEqual(yDocToRoleDocument(receiver));
    expect(after.decorations).toBe(before.decorations);
    expect(after.layerOrder).toBe(before.layerOrder);
    expect(after.groups!.find(group => group.id === 'inner')!.members)
      .toBe(before.groups!.find(group => group.id === 'inner')!.members);
    expect(after.groups!.find(group => group.id === 'outer'))
      .toBe(before.groups!.find(group => group.id === 'outer'));
  } finally {
    sender.destroy();
    receiver.destroy();
  }
});

it('retains the live identities of a multi-layer preview, not IDs reused by a peer', () => {
  const a = new Y.Doc(), b = new Y.Doc();
  try {
    const role = makeRoleDocument({ decorations: ['edited', 'replaced', 'deleted'].map(id => makeDecorationLayer(id)) });
    replaceYDocFromRole(a, role);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const snapshot = createRoleProjection(a)();
    const layers = getRoleYRoots(b).decorations;
    b.transact(() => {
      layers.get('edited')!.set('rotation', 35);
      layers.set('replaced', layers.get('replaced')!.clone());
      layers.delete('deleted');
    });
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    const ids = ['edited', 'replaced', 'deleted', 'never-present'];
    expect(retainYjsDecorationIds(a, snapshot, ids)).toEqual(['edited']);
    replaceYDocFromRole(a, role);
    expect(retainYjsDecorationIds(a, snapshot, ids)).toEqual([]);
  } finally {
    a.destroy();
    b.destroy();
  }
});


it('writes direct bidirectional patches to Y.Doc with staleLayer protection and parity with full diff', () => {
  const a = new Y.Doc();
  const b = new Y.Doc();
  try {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('a', { x: 1, y: 2 }), makeDecorationLayer('b', { x: 5, y: 6 })]
    });
    replaceYDocFromRole(a, initial, 'seed');
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const project = createRoleProjection(a);
    const snapshot = project();

    const draft = createRoleTransactionDraft(snapshot);
    expect(draft.translateDecorations(['a'], 10, -4)).toBe(true);
    expect(draft.toggleDecorationVisibility('b')).toBe(true);
    const committed = draft.finalize()!;
    expect(committed.directYjsEligible).toBe(true);

    getRoleYRoots(b).decorations.delete('b');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));

    expect(applyRolePatchToYDoc(a, committed.before, committed.after, committed.patch, LOCAL_YJS_ORIGIN)).toBe(true);
    const projected = project();
    expect(projected.decorations.find((d) => d.id === 'a')).toMatchObject({ x: 11, y: -2 });
    expect(projected.decorations.find((d) => d.id === 'b')).toBeUndefined();
  } finally {
    a.destroy();
    b.destroy();
  }
});

it('rebalances local orderKeys when inserting at unsplittable zero-prefix bounds', () => {
  const a = new Y.Doc();
  const b = new Y.Doc();
  try {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('layer-a'), makeDecorationLayer('layer-b')],
      layerOrder: ['__head_layer__', 'layer-a', 'layer-b']
    });
    replaceYDocFromRole(a, initial, 'seed');
    a.transact(() => {
      const { meta, decorations } = getRoleYRoots(a);
      (meta.get('headLayer') as Y.Map<unknown>).set('orderKey', '0');
      decorations.get('layer-a')!.set('orderKey', '00');
      decorations.get('layer-b')!.set('orderKey', 'V');
    }, 'seed');
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    const before = yDocToRoleDocument(a);
    const added = makeDecorationLayer('layer-new');
    const after = makeRoleDocument({
      ...before,
      decorations: [...before.decorations, added],
      layerOrder: ['layer-new', '__head_layer__', 'layer-a', 'layer-b']
    });

    expect(applyRoleDiffToYDoc(a, before, after, LOCAL_YJS_ORIGIN)).toBe(true);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(yDocToRoleDocument(a).layerOrder).toEqual(['layer-new', '__head_layer__', 'layer-a', 'layer-b']);
    expect(yDocToRoleDocument(b).layerOrder).toEqual(['layer-new', '__head_layer__', 'layer-a', 'layer-b']);
  } finally {
    a.destroy();
    b.destroy();
  }
});

it('keeps incremental projection identical to yDocToRoleDocument across randomized inserts, deletes, reorders, and edits', () => {
  const doc = new Y.Doc();
  try {
    const initial = makeRoleDocument({
      decorations: Array.from({ length: 12 }, (_, i) => makeDecorationLayer(`d-${i}`, { x: i }))
    });
    replaceYDocFromRole(doc, initial, 'seed');
    const project = createRoleProjection(doc);
    let current = project();

    let seed = 0x9e3779b9;
    const rand = (max: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % max;
    };

    let nextId = 100;
    for (let step = 0; step < 60; step += 1) {
      const op = rand(4);
      let next = current;
      if (op === 0 || current.decorations.length < 3) {
        const id = `d-${nextId++}`;
        const deco = makeDecorationLayer(id, { x: step });
        const orderPos = rand(current.layerOrder.length + 1);
        const nextOrder = current.layerOrder.slice();
        nextOrder.splice(orderPos, 0, id);
        const headIdx = nextOrder.indexOf('__head_layer__');
        const decoPos = orderPos > headIdx ? orderPos - 1 : orderPos;
        const nextDecos = current.decorations.slice();
        nextDecos.splice(decoPos, 0, deco);
        next = { ...current, decorations: nextDecos, layerOrder: nextOrder, updatedAt: `t-${step}` };
      } else if (op === 1) {
        const idx = rand(current.decorations.length);
        const removedId = current.decorations[idx].id;
        next = {
          ...current,
          decorations: current.decorations.filter((d) => d.id !== removedId),
          layerOrder: current.layerOrder.filter((id) => id !== removedId),
          updatedAt: `t-${step}`
        };
      } else if (op === 2) {
        const idx = rand(current.decorations.length);
        const nextDecos = current.decorations.slice();
        nextDecos[idx] = { ...nextDecos[idx], x: nextDecos[idx].x + 3, rotation: step };
        next = { ...current, decorations: nextDecos, updatedAt: `t-${step}` };
      } else {
        const from = rand(current.layerOrder.length);
        const to = rand(current.layerOrder.length);
        const nextOrder = current.layerOrder.slice();
        const [moved] = nextOrder.splice(from, 1);
        nextOrder.splice(to, 0, moved);
        next = { ...current, layerOrder: nextOrder, updatedAt: `t-${step}` };
      }
      applyRoleDiffToYDoc(doc, current, next, LOCAL_YJS_ORIGIN);
      current = project();
      expect(current).toEqual(yDocToRoleDocument(doc));
    }
  } finally {
    doc.destroy();
  }
});
