import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { buildLayerOrder } from '../editor/layerOrdering';
import { removeSelectedDecos } from '../editor/editorTransformUtils';
import { createRoleUndoManager } from './roleUndo';
import { enablePlacementSlots } from './rolePlacementSlots';
import { rawGroupsExcludeLayers } from './role-yjs/roots';
import { applyRoleDiffToYDoc, createRoleProjection, getRoleYRoots, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';

const member = (id: string) => ({ type: 'layer' as const, id });

describe('standard CRDT grouped-role deletion', () => {
  it.each([
    [1, false],
    [1, true],
    [2, false],
    [4, true],
    [64, false],
    [64, true],
    [65, false]
  ] as const)('preserves concurrent layer order and publishes group edits (%i deletions, group edit: %s)', (count, editGroup) => {
    const doc = new Y.Doc();
    const peer = new Y.Doc();
    const undo = createRoleUndoManager(doc);
    try {
      const ids = Array.from({ length: count }, (_, i) => `delete-${i}`);
      const decorations = ['a', 'b', 'c', 'e', ...ids].map(id => makeDecorationLayer(id));
      replaceYDocFromRole(
        doc,
        makeRoleDocument({
          decorations,
          groups: [makeDecorationGroup('g', { members: [member('a'), member('b')] })],
          layerOrder: buildLayerOrder(decorations, 2)
        })
      );
      const before = yDocToRoleDocument(doc);
      const beforeRoots = getRoleYRoots(doc);
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      const remoteEntry = getRoleYRoots(peer).decorations.get('b')!;
      remoteEntry.set('orderKey', 'a0');
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
      const after = removeSelectedDecos(before, ids)!;
      if (editGroup) {
        after.groups = [{ ...after.groups[0], members: [member('a'), member('c')] }];
      }
      const sync = () => {
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)));
        expect(yDocToRoleDocument(peer)).toEqual(yDocToRoleDocument(doc));
        expect(beforeRoots.decorations.get('b')?.get('orderKey')).toBe('a0');
        return yDocToRoleDocument(peer);
      };
      undo.beginTaggedTransaction('delete');
      expect(applyRoleDiffToYDoc(doc, before, after)).toBe(true);
      undo.endTaggedTransaction();
      const deleted = sync();
      for (const id of ids) expect(deleted.decorations.map(item => item.id)).not.toContain(id);
      expect(deleted.groups[0].members).toEqual(after.groups[0].members);
      expect(undo.undoByTxId('delete')).toBe('applied');
      const restored = sync();
      for (const id of ids) expect(restored.decorations.map(item => item.id)).toContain(id);
      expect(restored.groups[0].members).toEqual(before.groups[0].members);
      expect(undo.redoByTxId('delete')).toBe('applied');
      expect(sync()).toEqual(deleted);
    } finally {
      undo.destroy();
      doc.destroy();
      peer.destroy();
    }
  });

  it.each(['hidden claim', 'nested claim', 'replacement', 'changed survivor', 'changed order', 'head order', 'no source'] as const)(
    'keeps original fallback semantics with %s',
    mode => {
      const doc = new Y.Doc();
      const peer = new Y.Doc();
      try {
        const decorations = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => makeDecorationLayer(id));
        replaceYDocFromRole(
          doc,
          makeRoleDocument({
            decorations,
            groups: [
              makeDecorationGroup('g', { members: [member('a'), member('b')] }),
              makeDecorationGroup('parent', { members: [{ type: 'group', id: 'g' }, member('c')] })
            ],
            layerOrder: buildLayerOrder(decorations, 2)
          })
        );
        const roots = getRoleYRoots(doc);
        if (mode === 'hidden claim') {
          const hidden = new Y.Map<unknown>();
          const members = new Y.Map<string>();
          members.set('l:d', 'V');
          hidden.set('members', members);
          roots.groups.set('hidden', hidden);
        }
        const read = yDocToRoleDocument(doc);
        const before = mode === 'no source' ? { ...read } : read;
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
        if (mode === 'replacement') {
          const entries = getRoleYRoots(peer).decorations;
          const copy = entries.get('d')?.clone();
          if (copy) {
            copy.set('x', 88);
            entries.set('d', copy);
          }
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
        }
        const deleting = mode === 'nested claim' ? ['a', 'd'] : ['d', 'e'];
        const after = removeSelectedDecos(before, deleting)!;
        if (mode === 'changed survivor') after.decorations = after.decorations.map(item => (item.id === 'f' ? { ...item, x: 42 } : item));
        if (mode === 'changed order') {
          after.layerOrder = after.layerOrder.filter(id => id !== 'f');
          after.layerOrder.unshift('f');
        }
        if (mode === 'head order') {
          const head = after.layerOrder.find(id => !after.decorations.some(item => item.id === id));
          if (head) after.layerOrder = [...after.layerOrder.filter(id => id !== head), head];
        }
        expect(applyRoleDiffToYDoc(doc, before, after)).toBe(true);
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)));
        const final = yDocToRoleDocument(doc);
        expect(yDocToRoleDocument(peer)).toEqual(final);
        if (mode === 'replacement') {
          expect(final.decorations.find(l => l.id === 'd')?.x).toBe(88);
          expect(final.decorations.some(l => l.id === 'e')).toBe(false);
        } else for (const id of deleting) expect(final.decorations.some(l => l.id === id)).toBe(false);
        if (mode === 'changed survivor') expect(final.decorations.find(l => l.id === 'f')?.x).toBe(42);
        if (mode === 'changed order' || mode === 'head order') expect(final.layerOrder).toEqual(after.layerOrder);
        if (mode === 'nested claim') expect(final.groups?.some(group => group.id === 'g')).toBe(false);
      } finally {
        doc.destroy();
        peer.destroy();
      }
    }
  );

  it.each([
    'equal clone',
    'same reference',
    'peer name',
    'peer visibility',
    'peer order',
    'peer replacement',
    'local name',
    'local visibility',
    'local group order',
    'local member order',
    'local remove group',
    'slots',
    'compact'
  ] as const)('preserves local and remote group intent during layer deletion (%s)', mode => {
    const doc = new Y.Doc();
    const peer = new Y.Doc();
    const undo = createRoleUndoManager(doc);
    try {
      if (mode === 'slots' || mode === 'compact') {
        for (const editor of [doc, peer]) enablePlacementSlots(editor, mode === 'compact');
      }
      const decorations = ['a', 'b', 'c', 'd', 'e', 'f', 'x', 'y'].map(id => makeDecorationLayer(id));
      replaceYDocFromRole(
        doc,
        makeRoleDocument({
          decorations,
          layerOrder: buildLayerOrder(decorations, 3),
          groups: [
            makeDecorationGroup('g', { members: [member('a'), member('b')] }),
            makeDecorationGroup('parent', { members: [{ type: 'group', id: 'g' }, member('c')] }),
            makeDecorationGroup('other', { members: [member('d'), member('e')] })
          ]
        })
      );
      const before = yDocToRoleDocument(doc);
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      const groups = getRoleYRoots(peer).groups;
      const g = groups.get('g');
      if (mode === 'peer name') g?.set('name', 'Remote name');
      if (mode === 'peer visibility') g?.set('visible', false);
      if (mode === 'peer order') g?.set('orderKey', 'zz');
      if (mode === 'peer replacement' && g) {
        const replacement = g.clone();
        replacement.set('name', 'Remote replacement');
        groups.set('g', replacement);
      }
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
      const liveBefore = yDocToRoleDocument(doc);
      const after = removeSelectedDecos(before, ['x', 'y'])!;
      if (mode === 'same reference') after.groups = before.groups;
      else if (mode === 'local name') after.groups = after.groups?.map(group => (group.id === 'g' ? { ...group, name: 'Local name' } : group));
      else if (mode === 'local visibility') after.groups = after.groups?.map(group => (group.id === 'g' ? { ...group, visible: false } : group));
      else if (mode === 'local group order') after.groups = after.groups?.slice().reverse();
      else if (mode === 'local member order')
        after.groups = after.groups?.map(group => (group.id === 'g' ? { ...group, members: group.members.slice().reverse() } : group));
      else if (mode === 'local remove group') after.groups = after.groups?.filter(group => group.id !== 'other');
      const sync = () => {
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)));
        const projected = yDocToRoleDocument(doc);
        expect(yDocToRoleDocument(peer)).toEqual(projected);
        return projected;
      };
      undo.beginTaggedTransaction('remove');
      expect(applyRoleDiffToYDoc(doc, before, after)).toBe(true);
      undo.endTaggedTransaction();
      const deleted = sync();
      expect(deleted.decorations).toHaveLength(6);
      expect(deleted.groups).toEqual(mode.startsWith('local') ? after.groups : liveBefore.groups);
      expect(undo.undoByTxId('remove')).toBe('applied');
      const restored = sync();
      expect(restored.groups).toEqual(liveBefore.groups);
      expect(restored.decorations).toHaveLength(8);
      expect(undo.redoByTxId('remove')).toBe('applied');
      expect(sync()).toEqual(deleted);
    } finally {
      undo.destroy();
      doc.destroy();
      peer.destroy();
    }
  });
});

it('distinguishes live hidden membership claims from many historical deleted keys', () => {
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  try {
    const ids = Array.from({ length: 64 }, (_, i) => 'old-member-' + i);
    replaceYDocFromRole(
      doc,
      makeRoleDocument({
        decorations: ['a', 'b', ...ids].map(id => makeDecorationLayer(id)),
        groups: [makeDecorationGroup('g', { members: [member('a'), member('b')] })]
      })
    );
    const { groups } = getRoleYRoots(doc);
    const members = groups.get('g')?.get('members');
    if (!(members instanceof Y.Map)) throw new Error('Missing group members');
    doc.transact(() => {
      for (const id of ids) {
        members.set('l:' + id, 'V');
        members.delete('l:' + id);
      }
    });
    expect(members._map.size).toBeGreaterThanOrEqual(ids.length);
    expect(rawGroupsExcludeLayers(groups, ids)).toBe(true);

    const hidden = new Y.Map<unknown>();
    const hiddenMembers = new Y.Map<string>();
    hiddenMembers.set('l:' + ids[0], 'V');
    hidden.set('members', hiddenMembers);
    groups.set('hidden', hidden);
    expect(rawGroupsExcludeLayers(groups, ids)).toBe(false);
    groups.delete('hidden');
    expect(rawGroupsExcludeLayers(groups, ids)).toBe(true);

    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const project = createRoleProjection(peer);
    const beforePeer = project();
    const before = yDocToRoleDocument(doc);
    const after = removeSelectedDecos(before, ids);
    if (!after) throw new Error('Missing deletion');
    expect(applyRoleDiffToYDoc(doc, before, after)).toBe(true);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)));
    expect(project()).toEqual(yDocToRoleDocument(peer));
    expect(project()).toEqual(yDocToRoleDocument(doc));
    expect(project().groups).toBe(beforePeer.groups);
    expect(project().decorations.map(item => item.id)).toEqual(['a', 'b']);
  } finally {
    doc.destroy();
    peer.destroy();
  }
});
