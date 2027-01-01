import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { applyDecorationTransformTarget, applyTranslateDelta } from '../editor/editorTransformUtils';
import * as groupTree from '../editor/groupTree';
import { createRoleTransactionDraft } from '../editor/roleTransactionDraft';
import { projectRoleDocument } from './role-yjs/read';
import { getSnapshotSource } from './role-yjs/roots';
import { enablePlacementSlots } from './rolePlacementSlots';
import { createRoleUndoManager } from './roleUndo';
import {
  applyRoleDiffToYDoc,
  applyRolePatchToYDoc,
  createRoleProjection,
  getRoleYRoots,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole,
  retainYjsDecorationIds,
  yDocToRoleDocument
} from './roleYjsSchema';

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
          members: [
            { type: 'layer', id: 'd2' },
            { type: 'layer', id: 'd3' }
          ]
        }),
        makeDecorationGroup('g-parent', {
          name: 'Outer',
          members: [
            { type: 'layer', id: 'd1' },
            { type: 'group', id: 'g-child' }
          ]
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

  describe('incremental deletion outside raw group memberships', () => {
    function setup(mode: 'standard' | 'slots' | 'compact' = 'standard', extraCount = 0, grouped = true) {
      const extraIds = Array.from({ length: extraCount }, (_, i) => `extra-${i}`);
      const author = new Y.Doc();
      const receiver = new Y.Doc();
      if (mode !== 'standard') {
        enablePlacementSlots(author, mode === 'compact');
        enablePlacementSlots(receiver, mode === 'compact');
      }
      replaceYDocFromRole(
        author,
        makeRoleDocument({
          decorations: ['a', 'b', 'c', 'target', 'extra', ...extraIds].map(id => makeDecorationLayer(id)),
          layerOrder: ['a', 'target', HEAD_LAYER_ID, 'b', 'c', 'extra', ...extraIds],
          groups: grouped
            ? [
                makeDecorationGroup('child', {
                  members: [
                    { type: 'layer', id: 'a' },
                    { type: 'layer', id: 'b' }
                  ]
                }),
                makeDecorationGroup('parent', {
                  members: [
                    { type: 'group', id: 'child' },
                    { type: 'layer', id: 'c' }
                  ]
                })
              ]
            : []
        })
      );
      const sync = () => Y.applyUpdate(receiver, Y.encodeStateAsUpdate(author, Y.encodeStateVector(receiver)));
      sync();
      const read = createRoleProjection(receiver);
      const roots = getRoleYRoots(author);
      return {
        author,
        receiver,
        sync,
        read,
        roots,
        close: () => {
          receiver.destroy();
          author.destroy();
        }
      };
    }

    it('keeps existing nested groups and HEAD order when an unrelated layer is removed', () => {
      const { receiver, sync, read, roots, close } = setup();
      try {
        const before = read();
        roots.decorations.delete('target');
        sync();
        const after = read();
        expect(after).toEqual(yDocToRoleDocument(receiver));
        expect(after.layerOrder).toEqual(['a', HEAD_LAYER_ID, 'b', 'c', 'extra']);
        expect(after.groups).toBe(before.groups);
        expect(after.decorations[0]).toBe(before.decorations[0]);
      } finally {
        close();
      }
    });

    it.each([2, 4, 16, 17, 64, 256, 1024, 1025])('retains valid grouped projection only for bounded batch deletion (%i)', count => {
      const extraCount = Math.max(20, count + 4);
      const { author, receiver, sync, read, close } = setup('standard', extraCount);
      try {
        const before = read();
        const ids = new Set(Array.from({ length: count }, (_, i) => `extra-${i}`));
        const prior = yDocToRoleDocument(author);
        expect(
          applyRoleDiffToYDoc(author, prior, {
            ...prior,
            decorations: prior.decorations.filter(layer => !ids.has(layer.id)),
            layerOrder: prior.layerOrder.filter(id => !ids.has(id))
          })
        ).toBe(true);
        sync();
        const next = read();
        expect(next).toEqual(yDocToRoleDocument(receiver));
        expect(next.decorations).toHaveLength(extraCount + 5 - count);
        expect(next.layerOrder).toEqual(before.layerOrder.filter(id => !ids.has(id)));
        if (count <= 1024) expect(next.groups).toBe(before.groups);
        else expect(next.groups).not.toBe(before.groups);
        expect(next.decorations[0]).toBe(before.decorations[0]);
      } finally {
        close();
      }
    });

    it.each([17, 64, 256, 257])('retains ungrouped projection for bounded pure deletion (%i)', count => {
      const { author, receiver, sync, read, close } = setup('standard', count + 4, false);
      try {
        const before = read();
        const ids = new Set(Array.from({ length: count }, (_, i) => `extra-${i}`));
        const prior = yDocToRoleDocument(author);
        expect(
          applyRoleDiffToYDoc(author, prior, {
            ...prior,
            decorations: prior.decorations.filter(layer => !ids.has(layer.id)),
            layerOrder: prior.layerOrder.filter(id => !ids.has(id))
          })
        ).toBe(true);
        sync();
        const next = read();
        expect(next).toEqual(yDocToRoleDocument(receiver));
        expect(next.layerOrder).toEqual(before.layerOrder.filter(id => !ids.has(id)));
        expect(next.decorations).toHaveLength(9);
        if (count <= 256) expect(next.groups).toBe(before.groups);
        else expect(next.groups).not.toBe(before.groups);
      } finally {
        close();
      }
    });

    it.each([
      'small claim',
      'dense claim',
      'dense unrelated',
      'hidden claim',
      'head change',
      'replacement',
      'group change',
      'queued scalar',
      'queued insertion',
      'queued second deletion',
      'slots',
      'compact'
    ] as const)('large batch deletion preserves projection with %s', mode => {
      const { author, receiver, sync, read, roots, close } = setup(mode === 'slots' || mode === 'compact' ? mode : 'standard', 150);
      try {
        if (mode === 'small claim' || mode === 'dense claim' || mode === 'dense unrelated' || mode === 'hidden claim') {
          const members = new Y.Map<string>();
          const group = new Y.Map<unknown>();
          if (mode === 'dense claim' || mode === 'dense unrelated') {
            for (let i = 64; i < 140; i++) members.set(`l:extra-${i}`, `a${i}`);
          } else if (mode === 'small claim') members.set('l:extra-149', 'V');
          if (mode !== 'dense unrelated') members.set('l:extra-0', 'a0');
          group.set('members', members);
          roots.groups.set('Raw', group);
          sync();
        }
        const before = read();
        author.transact(() => {
          for (let i = 0; i < 64; i++) roots.decorations.delete(`extra-${i}`);
          if (mode === 'head change') (roots.meta.get('headLayer') as Y.Map<unknown>).set('orderKey', 'a0');
          if (mode === 'group change') roots.groups.get('child')?.set('name', 'Renamed');
          if (mode === 'replacement') {
            const copy = roots.decorations.get('extra')?.clone();
            if (copy) {
              copy.set('x', 123);
              roots.decorations.set('extra', copy);
            }
          }
        });
        sync();
        if (mode === 'queued scalar') roots.decorations.get('a')?.set('x', 77);
        if (mode === 'queued insertion') {
          const restored = new Y.Map<unknown>();
          restored.set('orderKey', 'V');
          restored.set('x', 66);
          roots.decorations.set('extra-0', restored);
        }
        if (mode === 'queued second deletion') roots.decorations.delete('extra-149');
        sync();
        const next = read();
        expect(next).toEqual(yDocToRoleDocument(receiver));
        if (mode === 'dense unrelated') expect(next.groups).toBe(before.groups);
        else if (mode !== 'queued scalar') expect(next.groups).not.toBe(before.groups);
        if (mode === 'queued scalar') expect(next.decorations.find(layer => layer.id === 'a')?.x).toBe(77);
        if (mode === 'queued insertion') expect(next.decorations.find(layer => layer.id === 'extra-0')?.x).toBe(66);
        if (mode === 'queued second deletion') expect(next.decorations.find(layer => layer.id === 'extra-149')).toBeUndefined();
        const fresh = new Y.Doc();
        if (mode === 'slots' || mode === 'compact') enablePlacementSlots(fresh, mode === 'compact');
        Y.applyUpdate(fresh, Y.encodeStateAsUpdate(receiver));
        expect(yDocToRoleDocument(fresh)).toEqual(next);
        fresh.destroy();
      } finally {
        close();
      }
    });

    it.each([
      [false, 16],
      [true, 16],
      [false, 500],
      [true, 500]
    ] as const)('batch removal undo/redo converges after offline peer edits (reverse: %s, count: %i)', (reverse, count) => {
      const extraCount = count + 4;
      const { author, receiver, sync, read, close } = setup('standard', extraCount);
      const peer = new Y.Doc();
      const undo = createRoleUndoManager(author);
      try {
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(author));
        const before = read();
        const ids = new Set(Array.from({ length: count }, (_, i) => `extra-${i}`));
        const prior = yDocToRoleDocument(author);
        undo.beginTaggedTransaction('batch-delete');
        expect(
          applyRoleDiffToYDoc(author, prior, {
            ...prior,
            decorations: prior.decorations.filter(layer => !ids.has(layer.id)),
            layerOrder: prior.layerOrder.filter(id => !ids.has(id))
          })
        ).toBe(true);
        undo.endTaggedTransaction();
        const local = Y.encodeStateAsUpdate(author, Y.encodeStateVector(receiver));
        const peerBefore = yDocToRoleDocument(peer);
        expect(
          applyRoleDiffToYDoc(peer, peerBefore, {
            ...peerBefore,
            decorations: peerBefore.decorations.map(layer => (layer.id === 'a' ? { ...layer, x: 87 } : layer))
          })
        ).toBe(true);
        const remote = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(receiver));
        for (const packet of reverse ? [remote, local] : [local, remote]) Y.applyUpdate(receiver, packet);
        Y.applyUpdate(author, remote);
        Y.applyUpdate(peer, local);
        const deleted = read();
        expect(deleted).toEqual(yDocToRoleDocument(receiver));
        expect(deleted.decorations).toHaveLength(9);
        expect(deleted.decorations.find(layer => layer.id === 'a')?.x).toBe(87);
        expect(deleted.groups).toEqual(before.groups);
        expect(undo.undoByTxId('batch-delete')).toBe('applied');
        sync();
        const restored = read();
        expect(restored.decorations).toHaveLength(extraCount + 5);
        expect(restored.decorations.find(layer => layer.id === 'a')?.x).toBe(87);
        expect(restored.groups).toEqual(before.groups);
        expect(undo.redoByTxId('batch-delete')).toBe('applied');
        sync();
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(author, Y.encodeStateVector(peer)));
        expect(read()).toEqual(yDocToRoleDocument(peer));
        expect(read().decorations).toEqual(deleted.decorations);
        expect(read().groups).toEqual(deleted.groups);
      } finally {
        undo.destroy();
        peer.destroy();
        close();
      }
    });

    it.each([
      'hidden claim',
      'nested member',
      'head changed',
      'group changed',
      'slots',
      'compact',
      'reinsert',
      'second deletion',
      'queued scalar',
      'replacement',
      'metadata'
    ] as const)('batch deletion preserves full projection when %s', mode => {
      const { author, receiver, sync, read, roots, close } = setup(mode === 'slots' || mode === 'compact' ? mode : 'standard', 5);
      try {
        if (mode === 'hidden claim') {
          const hidden = new Y.Map<unknown>();
          const members = new Y.Map<string>();
          members.set('l:target', 'V');
          hidden.set('members', members);
          roots.groups.set('hidden', hidden);
          sync();
        }
        const before = read();
        if (mode === 'queued scalar') {
          roots.decorations.get('a')!.set('x', 57);
          sync();
        }
        author.transact(() => {
          roots.decorations.delete(mode === 'nested member' ? 'b' : 'target');
          roots.decorations.delete('extra-0');
          if (mode === 'head changed') (roots.meta.get('headLayer') as Y.Map<unknown>).set('orderKey', 'a0');
          if (mode === 'group changed') roots.groups.get('child')?.set('name', 'Renamed');
          if (mode === 'metadata') roots.meta.set('name', 'Updated');
          if (mode === 'replacement') {
            const restored = roots.decorations.get('extra')!.clone();
            restored.set('x', 123);
            roots.decorations.set('extra', restored);
          }
        });
        sync();
        if (mode === 'reinsert') {
          const restored = new Y.Map<unknown>();
          restored.set('orderKey', 'V');
          restored.set('x', 123);
          roots.decorations.set('target', restored);
          sync();
        }
        if (mode === 'second deletion') {
          roots.decorations.delete('extra');
          sync();
        }
        const next = read();
        expect(next).toEqual(yDocToRoleDocument(receiver));
        if (mode === 'reinsert' || mode === 'replacement')
          expect(next.decorations.find(row => row.id === (mode === 'reinsert' ? 'target' : 'extra'))?.x).toBe(123);
        if (mode === 'queued scalar') expect(next.decorations.find(row => row.id === 'a')?.x).toBe(57);
        if (mode === 'second deletion') expect(next.decorations).toHaveLength(7);
        if (mode === 'hidden claim' || mode === 'nested member' || mode === 'slots' || mode === 'compact' || mode === 'replacement')
          expect(next.groups).not.toBe(before.groups);
        const fresh = new Y.Doc();
        if (mode === 'slots' || mode === 'compact') enablePlacementSlots(fresh, mode === 'compact');
        Y.applyUpdate(fresh, Y.encodeStateAsUpdate(receiver));
        expect(yDocToRoleDocument(fresh)).toEqual(next);
        fresh.destroy();
      } finally {
        close();
      }
    });

    it.each(['hidden claim', 'nested member', 'head changed', 'group changed', 'slots', 'compact', 'reinsert', 'second deletion'] as const)(
      'matches a fresh read for %s',
      mode => {
        const { author, receiver, sync, read, roots, close } = setup(mode === 'slots' || mode === 'compact' ? mode : 'standard');
        try {
          if (mode === 'hidden claim') {
            const hidden = new Y.Map<unknown>();
            const members = new Y.Map<string>();
            members.set('l:target', 'V');
            hidden.set('members', members);
            roots.groups.set('hidden', hidden);
            sync();
          }
          const before = read();
          expect(before.groups?.some(group => group.id === 'hidden')).toBe(false);
          author.transact(() => {
            roots.decorations.delete(mode === 'nested member' ? 'b' : 'target');
            if (mode === 'head changed') (roots.meta.get('headLayer') as Y.Map<unknown>).set('orderKey', 'a0');
            if (mode === 'group changed') roots.groups.get('child')?.set('name', 'Renamed');
          });
          sync();
          if (mode === 'reinsert') {
            const restored = new Y.Map<unknown>();
            restored.set('orderKey', 'V');
            restored.set('x', 123);
            roots.decorations.set('target', restored);
            sync();
          }
          if (mode === 'second deletion') {
            roots.decorations.delete('extra');
            sync();
          }
          const next = read();
          expect(next).toEqual(yDocToRoleDocument(receiver));
          if (mode === 'reinsert') expect(next.decorations.find(row => row.id === 'target')?.x).toBe(123);
          if (mode === 'second deletion') expect(next.decorations).toHaveLength(3);
          if (mode === 'hidden claim' || mode === 'nested member' || mode === 'slots' || mode === 'compact') {
            expect(next.groups).not.toBe(before.groups);
          }
        } finally {
          close();
        }
      }
    );
  });

  it('uses LIS minimal-move so dragging 1 of 200 layers mutates only 1 orderKey', () => {
    const doc = new Y.Doc();
    const decos = Array.from({ length: 200 }, (_, i) => makeDecorationLayer(`d-${i}`));
    const initial = makeRoleDocument({
      decorations: decos,
      layerOrder: [...decos.map(d => d.id), HEAD_LAYER_ID]
    });
    replaceYDocFromRole(doc, initial);

    const movedOrder = ['d-199', ...decos.slice(0, 199).map(d => d.id), HEAD_LAYER_ID];
    const next = {
      ...initial,
      layerOrder: movedOrder,
      decorations: [decos[199], ...decos.slice(0, 199)]
    };

    const { decorations } = getRoleYRoots(doc);
    let orderKeyWrites = 0;
    decorations.observeDeep(events => {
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
    const d1 = mergedA.decorations.find(d => d.id === 'd1')!;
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
    const d1AfterUndo = afterUndoA.decorations.find(d => d.id === 'd1')!;
    expect(d1AfterUndo.x).toBe(0);
    expect(d1AfterUndo.visible).toBe(false);
  });
});

describe('incremental collaboration transforms', () => {
  it.each([true, false])('preserves remote deletes and order across stale rename (delete first: %s)', deleteFirst => {
    const local = new Y.Doc();
    const remote = new Y.Doc();
    replaceYDocFromRole(
      local,
      makeRoleDocument({
        decorations: ['a', 'b', 'c', 'aa', 'bb', 'cc'].map(id => makeDecorationLayer(id)),
        groups: ['a', 'b', 'c'].map(id =>
          makeDecorationGroup('g-' + id, {
            members: [
              { type: 'layer', id },
              { type: 'layer', id: id + id }
            ]
          })
        )
      })
    );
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
      ...remaining,
      layerOrder: ['c', 'b', HEAD_LAYER_ID, 'aa', 'bb', 'cc'],
      groups: [...remaining.groups].reverse()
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
    const group = (ids: string) =>
      makeDecorationGroup('g', {
        members: [...ids].map(id => ({ type: 'layer', id }))
      });
    replaceYDocFromRole(
      doc,
      makeRoleDocument({
        decorations: [...'abcde'].map(id => makeDecorationLayer(id)),
        groups: [group('abc')]
      })
    );
    const stale = yDocToRoleDocument(doc);
    const roots = getRoleYRoots(doc);
    const undo = new Y.UndoManager([roots.groups, roots.decorations], {
      trackedOrigins: new Set([LOCAL_YJS_ORIGIN])
    });
    applyRoleDiffToYDoc(
      doc,
      stale,
      {
        ...stale,
        layerOrder: [...stale.layerOrder].reverse(),
        groups: [group('abd')]
      },
      'remote'
    );
    const remote = yDocToRoleDocument(doc);
    applyRoleDiffToYDoc(doc, stale, {
      ...stale,
      groups: [group('abce')],
      decorations: [...stale.decorations, makeDecorationLayer('x')],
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
    replaceYDocFromRole(
      a,
      makeRoleDocument({
        decorations: [...'abcdefgh'].map(id => makeDecorationLayer(id)),
        groups: ['ab', 'cd', 'ef', 'gh'].map(pair =>
          makeDecorationGroup(pair, {
            members: [...pair].map(id => ({ type: 'layer', id }))
          })
        )
      })
    );
    const seed = Y.encodeStateAsUpdate(a);
    const vector = Y.encodeStateVector(a);
    Y.applyUpdate(b, seed);
    Y.applyUpdate(c, seed);
    const role = yDocToRoleDocument(a);
    const [g1, g2, g3, g4] = role.groups;
    const undo = new Y.UndoManager(getRoleYRoots(a).groups, { trackedOrigins: new Set([LOCAL_YJS_ORIGIN]) });
    applyRoleDiffToYDoc(a, role, { ...role, groups: [g2, g3, g1, g4] });
    applyRoleDiffToYDoc(b, role, { ...role, groups: [g1, g4, g2, g3], layerOrder: [HEAD_LAYER_ID, ...'bcadefgh'] });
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
    for (const doc of docs) doc.destroy();
  });

  it('uses a surviving successor for prefix inserts and splits a concurrent key tie locally', () => {
    const doc = new Y.Doc();
    replaceYDocFromRole(
      doc,
      makeRoleDocument({
        decorations: [...'abc'].map(id => makeDecorationLayer(id))
      })
    );
    const { decorations } = getRoleYRoots(doc);
    const stale = yDocToRoleDocument(doc);
    decorations.get('b')!.set('orderKey', decorations.get('a')!.get('orderKey'));
    const last = decorations.get('c')!.get('orderKey');
    applyRoleDiffToYDoc(doc, stale, {
      ...stale,
      decorations: [...stale.decorations, makeDecorationLayer('x'), makeDecorationLayer('y')],
      layerOrder: ['x', HEAD_LAYER_ID, 'a', 'y', 'b', 'c']
    });
    expect(yDocToRoleDocument(doc).layerOrder).toEqual(['x', HEAD_LAYER_ID, 'a', 'y', 'b', 'c']);
    expect(decorations.get('c')!.get('orderKey')).toBe(last);
    doc.destroy();
  });

  it('appends a new group after remote additions when all original groups disappeared', () => {
    const doc = new Y.Doc();
    const group = (pair: string) =>
      makeDecorationGroup(pair, {
        members: [...pair].map(id => ({ type: 'layer', id }))
      });
    replaceYDocFromRole(
      doc,
      makeRoleDocument({
        decorations: [...'abcdef'].map(id => makeDecorationLayer(id)),
        groups: [group('ab')]
      })
    );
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
      ...renamed,
      camp: 'royal',
      gender: 'female',
      positionRange: 123,
      headLayer: { ...before.headLayer, rotation: 30 },
      parts: { ...before.parts, head: 'changed' }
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
    const transformed = applyDecorationTransformTarget(next, [{ id: 'b', x: 7, y: 8, rotation: 27, scaleX: 2, scaleY: 0.8 }]);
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
    const left = new Y.Doc(),
      right = new Y.Doc();
    replaceYDocFromRole(left, makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')] }));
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
    replaceYDocFromRole(
      sender,
      makeRoleDocument({
        decorations: ['a', 'b', 'c', 'd'].map(id => makeDecorationLayer(id)),
        groups: [
          makeDecorationGroup('inner', {
            members: [
              { type: 'layer', id: 'a' },
              { type: 'layer', id: 'b' }
            ]
          }),
          makeDecorationGroup('outer', {
            members: [
              { type: 'group', id: 'inner' },
              { type: 'layer', id: 'c' }
            ]
          })
        ]
      })
    );
    Y.applyUpdate(receiver, Y.encodeStateAsUpdate(sender));
    const project = createRoleProjection(receiver);
    const before = project();
    const local = yDocToRoleDocument(sender);
    const vector = Y.encodeStateVector(receiver);

    expect(
      applyRoleDiffToYDoc(sender, local, {
        ...local,
        groups: local.groups!.map(group => (group.id === 'inner' ? { ...group, name: 'Renamed' } : group))
      })
    ).toBe(true);
    Y.applyUpdate(receiver, Y.encodeStateAsUpdate(sender, vector), 'remote');
    const after = project();
    expect(after).toEqual(yDocToRoleDocument(receiver));
    expect(after.decorations).toBe(before.decorations);
    expect(after.layerOrder).toBe(before.layerOrder);
    expect(after.groups!.find(group => group.id === 'inner')!.members).toBe(before.groups!.find(group => group.id === 'inner')!.members);
    expect(after.groups!.find(group => group.id === 'outer')).toBe(before.groups!.find(group => group.id === 'outer'));
  } finally {
    sender.destroy();
    receiver.destroy();
  }
});

it('projects a grouped transform batch and observes group-root empty/nonempty transitions', () => {
  const sender = new Y.Doc();
  const receiver = new Y.Doc();
  const sync = () => Y.applyUpdate(receiver, Y.encodeStateAsUpdate(sender, Y.encodeStateVector(receiver)), 'remote');
  try {
    const ids = Array.from({ length: 201 }, (_, i) => 'grouped-' + i);
    const groups = Array.from({ length: 100 }, (_, i) =>
      makeDecorationGroup('g-' + i, {
        members: ids.slice(i * 2, i * 2 + 2).map(id => ({ type: 'layer' as const, id }))
      })
    );
    replaceYDocFromRole(sender, makeRoleDocument({ decorations: ids.map(id => makeDecorationLayer(id)), groups }));
    sync();
    const project = createRoleProjection(receiver);
    const before = project();
    let current = yDocToRoleDocument(sender);
    expect(
      applyRoleDiffToYDoc(sender, current, {
        ...current,
        decorations: current.decorations.map((d, i) => (i < 200 ? { ...d, x: d.x + 2, rotation: 10 } : d)),
        groups: current.groups!.map((g, i) => (i === 0 ? { ...g, name: 'Renamed' } : g))
      })
    ).toBe(true);
    sync();
    const after = project();
    expect(after).toEqual(yDocToRoleDocument(receiver));
    expect(after.layerOrder).toBe(before.layerOrder);
    expect(after.decorations[200]).toBe(before.decorations[200]);
    expect(after.groups![0].members).toBe(before.groups![0].members);
    expect(after.groups![99]).toBe(before.groups![99]);

    for (const nextGroups of [[], groups]) {
      current = yDocToRoleDocument(sender);
      expect(
        applyRoleDiffToYDoc(sender, current, {
          ...current,
          groups: nextGroups,
          decorations: current.decorations.map((d, i) => (i === 0 ? { ...d, y: d.y + 3 } : d))
        })
      ).toBe(true);
      sync();
      expect(project()).toEqual(yDocToRoleDocument(receiver));
      expect(project().groups).toHaveLength(nextGroups.length);
    }
  } finally {
    sender.destroy();
    receiver.destroy();
  }
});

it('retains the live identities of a multi-layer preview, not IDs reused by a peer', () => {
  const a = new Y.Doc(),
    b = new Y.Doc();
  try {
    const role = makeRoleDocument({
      decorations: ['edited', 'replaced', 'deleted'].map(id => makeDecorationLayer(id))
    });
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
    expect(projected.decorations.find(d => d.id === 'a')).toMatchObject({ x: 11, y: -2 });
    expect(projected.decorations.find(d => d.id === 'b')).toBeUndefined();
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
          decorations: current.decorations.filter(d => d.id !== removedId),
          layerOrder: current.layerOrder.filter(id => id !== removedId),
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

it.each([false, true])('keeps batched order, HEAD fields and group renames in sync (compact: %s)', compact => {
  const remote = new Y.Doc();
  const peer = new Y.Doc();
  const sync = () => Y.applyUpdate(peer, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(peer)), 'remote');
  try {
    if (compact) {
      enablePlacementSlots(remote, true);
      enablePlacementSlots(peer, true);
    }
    replaceYDocFromRole(
      remote,
      makeRoleDocument({
        decorations: ['a', 'b', 'c'].map(id => makeDecorationLayer(id)),
        groups: [makeDecorationGroup('g', { members: ['a', 'b'].map(id => ({ type: 'layer', id })) })],
        layerOrder: [HEAD_LAYER_ID, 'a', 'b', 'c']
      })
    );
    sync();
    const project = createRoleProjection(peer);
    const seed = project();
    const roots = getRoleYRoots(remote);
    roots.decorations.get('a')!.set('orderKey', 'zz');
    sync();
    remote.transact(() => {
      const head = roots.meta.get('headLayer') as Y.Map<unknown>;
      head.set('orderKey', 'zzz');
      head.set('rotation', 19);
      roots.groups.get('g')!.set('name', 'New group name');
      roots.decorations.get('b')!.set('rotation', 13);
    });
    sync();
    const next = project();
    expect(next).toEqual(yDocToRoleDocument(peer));
    expect(next.groups[0].members).toBe(seed.groups[0].members);
    expect(next.layerOrder.at(-1)).toBe(HEAD_LAYER_ID);
    expect(next.headLayer.rotation).toBe(19);
    roots.decorations.get('a')!.set('rotation', 31);
    sync();
    expect(project()).toEqual(yDocToRoleDocument(peer));
  } finally {
    remote.destroy();
    peer.destroy();
  }
});

describe.each(['standard', 'compact'] as const)('%s placement layer projection', mode => {
  const member = (id: string) => ({ type: 'layer' as const, id });
  const group = (id: string, ids: string) => makeDecorationGroup(id, { members: [...ids].map(member) });
  const fixture = () =>
    makeRoleDocument({
      decorations: [...'abcdxy'].map(id => makeDecorationLayer(id)),
      groups: [group('A', 'abx'), group('B', 'cd')],
      layerOrder: [...'abcdxy', HEAD_LAYER_ID]
    });
  function pair() {
    const sender = new Y.Doc(),
      receiver = new Y.Doc();
    if (mode !== 'standard') {
      for (const doc of [sender, receiver]) enablePlacementSlots(doc, true);
    }
    const sync = () => Y.applyUpdate(receiver, Y.encodeStateAsUpdate(sender, Y.encodeStateVector(receiver)), 'peer');
    replaceYDocFromRole(sender, fixture());
    sync();
    const read = createRoleProjection(receiver);
    const transfer = (to: string) => {
      const before = yDocToRoleDocument(sender);
      expect(
        applyRoleDiffToYDoc(sender, before, {
          ...before,
          groups: [group('A', to === 'A' ? 'abx' : 'ab'), group('B', to === 'B' ? 'cdx' : 'cd')]
        })
      ).toBe(true);
      sync();
    };
    return { sender, receiver, sync, read, transfer };
  }

  it('reuses layer identities and order for a remote group move, but still reads queued scalar writes', () => {
    const { sender, receiver, sync, read, transfer } = pair();
    try {
      const before = read();
      transfer('B');
      const grouped = read();
      expect(grouped).toEqual(yDocToRoleDocument(receiver));
      expect(grouped.decorations).toBe(before.decorations);
      expect(grouped.layerOrder).toBe(before.layerOrder);
      const maps = getRoleYRoots(sender).decorations;
      maps.get('x')!.set('rotation', 20);
      sync();
      transfer('A');
      maps.get('y')!.set('opacity', 0.5);
      sync();
      const merged = read();
      expect(merged).toEqual(yDocToRoleDocument(receiver));
      expect(merged.layerOrder).toBe(before.layerOrder);
      expect(merged.decorations[0]).toBe(grouped.decorations[0]);
      expect(merged.decorations.find(layer => layer.id === 'x')?.rotation).toBe(20);
      expect(merged.decorations.find(layer => layer.id === 'y')?.opacity).toBe(0.5);
      expect(before.decorations.find(layer => layer.id === 'x')?.rotation).toBe(0);
    } finally {
      sender.destroy();
      receiver.destroy();
    }
  });

  it('invalidates retained layer order for coalesced reorder, HEAD order, same-ID replacement and full import', () => {
    const { sender, receiver, sync, read, transfer } = pair();
    try {
      const before = read();
      transfer('B');
      const { meta, decorations } = getRoleYRoots(sender);
      decorations.get('x')!.set('orderKey', 'zz');
      sync();
      sender.transact(() => {
        const replacement = decorations.get('a')!.clone();
        replacement.set('rotation', 77);
        decorations.set('a', replacement);
        (meta.get('headLayer') as Y.Map<unknown>).set('orderKey', 'zzz');
      });
      sync();
      const merged = read();
      expect(merged).toEqual(yDocToRoleDocument(receiver));
      expect(merged.layerOrder).not.toBe(before.layerOrder);
      expect(merged.layerOrder.slice(-2)).toEqual(['x', HEAD_LAYER_ID]);
      expect(merged.decorations.find(layer => layer.id === 'a')?.rotation).toBe(77);
      expect(merged.decorations.find(layer => layer.id === 'b')).toBe(before.decorations[1]);
      transfer('A');
      replaceYDocFromRole(sender, { ...fixture(), name: 'new import' });
      sync();
      const imported = read();
      expect(imported).toEqual(yDocToRoleDocument(receiver));
      expect(imported.name).toBe('new import');
      expect(imported.decorations[0]).not.toBe(merged.decorations[0]);
    } finally {
      sender.destroy();
      receiver.destroy();
    }
  });
});

it('rebuilds layer order when a queued sparse reorder is followed by group creation', () => {
  const doc = new Y.Doc();
  try {
    const fixture = makeRoleDocument({
      decorations: ['a', 'b', 'c'].map(id => makeDecorationLayer(id)),
      layerOrder: ['a', 'b', 'c', HEAD_LAYER_ID]
    });
    replaceYDocFromRole(doc, fixture);
    const project = createRoleProjection(doc);
    const previous = project();
    getRoleYRoots(doc).decorations.get('a')!.set('orderKey', 'zz');
    const reordered = yDocToRoleDocument(doc);
    expect(reordered.layerOrder).not.toEqual(previous.layerOrder);
    expect(
      applyRoleDiffToYDoc(doc, reordered, {
        ...reordered,
        groups: [
          makeDecorationGroup('new', {
            members: [
              { type: 'layer', id: 'a' },
              { type: 'layer', id: 'b' }
            ]
          })
        ]
      })
    ).toBe(true);
    expect(project()).toEqual(yDocToRoleDocument(doc));
    expect(project().layerOrder).toEqual(reordered.layerOrder);
  } finally {
    doc.destroy();
  }
});

it('does not project a queued transform onto a replacement with the same layer ID', () => {
  const doc = new Y.Doc();
  try {
    const fixture = makeRoleDocument({ decorations: ['a', 'b', 'c'].map(id => makeDecorationLayer(id)) });
    replaceYDocFromRole(doc, fixture, 'seed');
    const read = createRoleProjection(doc);
    const initial = read();
    const { decorations } = getRoleYRoots(doc);
    const removed = decorations.get('b')!;
    const data = removed.toJSON();
    removed.set('rotation', 90);
    decorations.delete('b');
    const replacement = new Y.Map<unknown>();
    for (const [key, value] of Object.entries(data)) replacement.set(key, value);
    replacement.set('rotation', 45);
    decorations.set('b', replacement);
    const next = read();
    expect(next).toEqual(yDocToRoleDocument(doc));
    expect(next.decorations.find(item => item.id === 'b')?.rotation).toBe(45);
    expect(next.decorations.find(item => item.id === 'a')).toBe(initial.decorations.find(item => item.id === 'a'));
    expect(
      applyRoleDiffToYDoc(doc, initial, {
        ...initial,
        decorations: initial.decorations.map(item => (item.id === 'b' ? { ...item, rotation: 180 } : item))
      })
    ).toBe(false);
    expect(read().decorations.find(item => item.id === 'b')?.rotation).toBe(45);
  } finally {
    doc.destroy();
  }
});

describe('canonical group membership validation with sparse and dense layers', () => {
  it.each([
    [64, false],
    [6, false],
    [64, true],
    [6, true]
  ] as const)('matches full membership validation after group and layer edits (%i layers, compact: %s)', (layerCount, compact) => {
    const doc = new Y.Doc();
    try {
      if (compact) enablePlacementSlots(doc, true);
      const ids = Array.from({ length: layerCount }, (_, i) => `d${i}`);
      replaceYDocFromRole(
        doc,
        makeRoleDocument({
          decorations: ids.map(id => makeDecorationLayer(id)),
          layerOrder: [HEAD_LAYER_ID, ...ids],
          groups: [
            makeDecorationGroup('A', {
              members: [
                { type: 'layer', id: HEAD_LAYER_ID },
                { type: 'layer', id: 'd0' },
                { type: 'layer', id: 'd1' }
              ]
            }),
            makeDecorationGroup('B', {
              members: [
                { type: 'group', id: 'A' },
                { type: 'layer', id: 'd2' }
              ]
            }),
            makeDecorationGroup('C', {
              members: [
                { type: 'layer', id: 'd3' },
                { type: 'layer', id: 'd4' },
                { type: 'layer', id: 'd5' }
              ]
            })
          ]
        })
      );
      const read = createRoleProjection(doc);
      const roots = getRoleYRoots(doc);
      const members = (id: string) => roots.groups.get(id)!.get('members') as Y.Map<string>;
      const check = () => {
        const before = Y.encodeStateAsUpdate(doc);
        const fresh = yDocToRoleDocument(doc);
        const layers = { decorations: fresh.decorations, layerOrder: fresh.layerOrder };
        // Omitting retained sources forces the original exact-order Set path.
        const exact = projectRoleDocument(doc, undefined, undefined, { layers });
        expect(fresh).toEqual(exact);
        expect(read()).toEqual(exact);
        expect(projectRoleDocument(doc, undefined, undefined, { layers, sources: getSnapshotSource(doc, fresh)?.layers })).toEqual(exact);
        expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      };
      const normalize = vi.spyOn(groupTree, 'normalizeGroupsForRole');
      try {
        const valid = yDocToRoleDocument(doc);
        expect(normalize).not.toHaveBeenCalled();
        expect(valid.groups).toEqual(groupTree.normalizeGroupsForRole(valid));
        if (compact) {
          normalize.mockClear();
          members('C').set('l:missing', 'z');
          const invalid = yDocToRoleDocument(doc);
          expect(normalize).toHaveBeenCalled();
          expect(invalid.groups).toEqual(valid.groups);
          members('C').delete('l:missing');
        }
      } finally {
        normalize.mockRestore();
      }
      check();
      // Competing claims, missing member, and cyclic ancestry must use the
      // same resolver regardless of whether the sparse membership check runs.
      members('C').set('l:d0', 'z');
      check();
      members('C').delete('l:d0');
      members('C').set('l:missing', 'z');
      check();
      members('C').delete('l:missing');
      members('A').set('g:B', 'z');
      check();
      members('A').delete('g:B');
      roots.decorations.set('malformed', 'invalid' as unknown as Y.Map<unknown>);
      members('C').set('l:malformed', 'z');
      check();
      roots.decorations.delete('malformed');
      members('C').delete('l:malformed');
      roots.decorations.delete('d1');
      check();
      roots.decorations.set('d1', roots.decorations.get('d2')!.clone());
      check();
      roots.decorations.get('d1')!.set('orderKey', 'zz');
      check();
    } finally {
      doc.destroy();
    }
  });
});

it('reuses grouped standard-room projection for pure layer moves and invalidates it for subsequent structure changes', () => {
  const doc = new Y.Doc();
  try {
    const ids = Array.from({ length: 100 }, (_, i) => 'grouped-sort-' + i);
    replaceYDocFromRole(
      doc,
      makeRoleDocument({
        decorations: ids.map(id => makeDecorationLayer(id)),
        layerOrder: [...ids, HEAD_LAYER_ID],
        groups: [
          makeDecorationGroup('group', {
            members: ids.slice(0, 3).map(id => ({ type: 'layer', id }))
          })
        ]
      })
    );
    const project = createRoleProjection(doc);
    const original = project();
    const applyMove = (id: string, offset: number) => {
      const before = yDocToRoleDocument(doc);
      const layerOrder = before.layerOrder.filter(key => key !== id);
      layerOrder.splice(offset, 0, id);
      expect(applyRoleDiffToYDoc(doc, before, { ...before, layerOrder })).toBe(true);
    };
    // Move both an unrelated layer and a grouped member. Group order and
    // membership are independent of the global layerOrder key.
    applyMove(ids[99], 4);
    const moved = project();
    expect(moved).toEqual(yDocToRoleDocument(doc));
    expect(moved.groups).toBe(original.groups);
    expect(moved.decorations.find(d => d.id === ids[50])).toBe(original.decorations[50]);
    applyMove(ids[1], 12);
    expect(project()).toEqual(yDocToRoleDocument(doc));

    // Do not read between a pure move and subsequent scalar/group/structural
    // updates: the accumulated projection must still match a full read.
    applyMove(ids[98], 4);
    const roots = getRoleYRoots(doc);
    roots.decorations.get(ids[50])?.set('x', 33);
    roots.groups.get('group')?.set('name', 'Renamed');
    expect(project()).toEqual(yDocToRoleDocument(doc));
    applyMove(ids[97], 5);
    roots.decorations.delete(ids[0]);
    expect(project()).toEqual(yDocToRoleDocument(doc));
    applyMove(ids[96], 7);
    const before = yDocToRoleDocument(doc);
    const layerOrder = before.layerOrder.filter(id => id !== HEAD_LAYER_ID);
    layerOrder.splice(3, 0, HEAD_LAYER_ID);
    applyRoleDiffToYDoc(doc, before, { ...before, layerOrder });
    expect(project()).toEqual(yDocToRoleDocument(doc));
  } finally {
    doc.destroy();
  }
});

import { computeMinimalOrderKeyUpdates } from './role-yjs/orderKeys';

it('expands right across unanchored items without invalid fractional bounds', () => {
  const target = ['A', 'B', 'X', 'C', 'Y', 'D'];
  const current = new Map([
    ['A', '0'],
    ['B', '0'],
    ['C', '00'],
    ['D', '00']
  ]);
  const updates = computeMinimalOrderKeyUpdates(target, current);
  const resolved = target.map(id => updates.get(id) ?? current.get(id)!);
  for (let i = 1; i < resolved.length; i += 1) {
    expect(resolved[i - 1] < resolved[i]).toBe(true);
  }
});

it('tracks orderRevision on fresh docs, preserves staleness across scalar writes, and refreshes projection layer sources', () => {
  const doc = new Y.Doc();
  try {
    const initial = makeRoleDocument({
      decorations: ['a', 'b', 'c'].map(id => makeDecorationLayer(id)),
      layerOrder: ['a', 'b', 'c', HEAD_LAYER_ID]
    });
    replaceYDocFromRole(doc, initial, 'seed');
    const project = createRoleProjection(doc);
    const fresh = project();

    // Concurrent peer reorders c before a while local client still holds `fresh`
    const roots = getRoleYRoots(doc);
    roots.decorations.get('c')!.set('orderKey', '00');

    // Local scalar edit from stale `fresh` must NOT promote `afterScalar` to current orderRevision
    const afterScalar = {
      ...fresh,
      decorations: fresh.decorations.map(d => (d.id === 'a' ? { ...d, x: 25 } : d))
    };
    expect(applyRoleDiffToYDoc(doc, fresh, afterScalar, LOCAL_YJS_ORIGIN)).toBe(true);

    // Subsequent move from `afterScalar` must fall back cleanly and match canonical projection
    const moved = {
      ...afterScalar,
      layerOrder: ['b', 'a', 'c', HEAD_LAYER_ID]
    };
    applyRoleDiffToYDoc(doc, afterScalar, moved, LOCAL_YJS_ORIGIN);
    expect(project()).toEqual(yDocToRoleDocument(doc));

    // Coalesce a layer replacement (changedEntries) + an orderKey change before reading projection:
    // SnapshotSource.layers must be refreshed so retainYjsDecorationIds stays accurate.
    const beforeCoalesced = project();
    const replacement = roots.decorations.get('a')!.clone();
    replacement.set('x', 99);
    doc.transact(() => {
      roots.decorations.set('a', replacement);
    }, 'remote');
    doc.transact(() => {
      roots.decorations.get('b')!.set('orderKey', 'zz');
    }, 'remote');
    const afterCoalesced = project();
    expect(afterCoalesced).toEqual(yDocToRoleDocument(doc));
    expect(retainYjsDecorationIds(doc, beforeCoalesced, ['a', 'b'])).toEqual(['b']);
    expect(retainYjsDecorationIds(doc, afterCoalesced, ['a', 'b'])).toEqual(['a', 'b']);
  } finally {
    doc.destroy();
  }
});
