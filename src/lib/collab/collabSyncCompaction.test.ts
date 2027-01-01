import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { mayShrinkSyncUpdate } from './collabSyncCompaction';
import { createRoleUndoManager } from './roleUndo';
import { replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';

const role = makeRoleDocument({
  decorations: [makeDecorationLayer('layer')],
  groups: [
    makeDecorationGroup('parent', { members: [{ type: 'group', id: 'child' }] }),
    makeDecorationGroup('child', { members: [{ type: 'layer', id: 'layer' }] })
  ]
});

describe('reconnect compaction eligibility', () => {
  test.each([true, false])('matches the cleaned payload for one live import (peer already seeded: %s)', seeded => {
    const doc = new Y.Doc();
    const clean = new Y.Doc();
    try {
      replaceYDocFromRole(doc, role);
      const scope = Y.encodeStateVector(seeded ? doc : clean);
      const undo = createRoleUndoManager(doc);
      undo.beginTaggedTransaction('import');
      replaceYDocFromRole(doc, { ...role, name: 'first' });
      undo.stopCapturing();
      undo.endTaggedTransaction();
      expect(mayShrinkSyncUpdate(doc, scope)).toBe(false);
      Y.applyUpdate(clean, Y.encodeStateAsUpdate(doc));
      expect(Y.encodeStateAsUpdate(clean, scope)).toEqual(Y.encodeStateAsUpdate(doc, scope));
      expect(undo.undoByTxId('import')).toBe('applied');
      expect(yDocToRoleDocument(doc).name).toBe(role.name);
      expect(undo.redoByTxId('import')).toBe('applied');
      expect(yDocToRoleDocument(doc).name).toBe('first');
    } finally {
      doc.destroy();
      clean.destroy();
    }
  });

  test('skips an already collected reconnect tail without changing its bytes', () => {
    const doc = new Y.Doc();
    const clean = new Y.Doc();
    const empty = new Y.Doc();
    try {
      replaceYDocFromRole(doc, role);
      const initial = Y.encodeStateVector(doc);
      for (const name of ['first', 'second', 'third']) replaceYDocFromRole(doc, { ...role, name });
      Y.applyUpdate(clean, Y.encodeStateAsUpdate(doc));
      for (const scope of [initial, Y.encodeStateVector(empty)]) {
        expect(mayShrinkSyncUpdate(doc, scope)).toBe(false);
        expect(Y.encodeStateAsUpdate(clean, scope)).toEqual(Y.encodeStateAsUpdate(doc, scope));
      }
      expect(yDocToRoleDocument(clean)).toEqual(yDocToRoleDocument(doc));
    } finally {
      doc.destroy();
      clean.destroy();
      empty.destroy();
    }
  });

  test('does not skip compaction when an offline import supersedes an earlier one', () => {
    const doc = new Y.Doc();
    const clean = new Y.Doc();
    try {
      replaceYDocFromRole(doc, role);
      const scope = Y.encodeStateVector(doc);
      createRoleUndoManager(doc);
      for (const name of ['first', 'second', 'third']) replaceYDocFromRole(doc, { ...role, name });
      expect(mayShrinkSyncUpdate(doc, scope)).toBe(true);
      Y.applyUpdate(clean, Y.encodeStateAsUpdate(doc));
      expect(Y.encodeStateAsUpdate(clean, scope).length).toBeLessThan(Y.encodeStateAsUpdate(doc, scope).length);
    } finally {
      doc.destroy();
      clean.destroy();
    }
  });

  test('keeps the conservative path for other live sequence items and pending clock ranges', () => {
    const doc = new Y.Doc();
    const tailOnly = new Y.Doc();
    try {
      const empty = Y.encodeStateVector(tailOnly);
      doc.getArray('unrelated').push([new Y.Map()]);
      expect(mayShrinkSyncUpdate(doc, empty)).toBe(true);
      const first = Y.encodeStateVector(doc);
      doc.getMap('later').set('x', 1);
      Y.applyUpdate(tailOnly, Y.encodeStateAsUpdate(doc, first));
      expect(tailOnly.store.pendingStructs).not.toBeNull();
      expect(mayShrinkSyncUpdate(tailOnly, empty)).toBe(true);
    } finally {
      doc.destroy();
      tailOnly.destroy();
    }
  });
});
