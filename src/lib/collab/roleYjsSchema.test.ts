import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import {
  applyRoleDiffToYDoc,
  getRoleYRoots,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole,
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
