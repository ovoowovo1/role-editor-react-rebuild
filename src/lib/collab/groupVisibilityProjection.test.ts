import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { createRoleUndoManager } from './roleUndo';
import { enablePlacementSlots } from './rolePlacementSlots';
import { getRoleYRoots, LOCAL_YJS_ORIGIN, memberKey } from './role-yjs/roots';
import { createRoleProjection, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';

const leaf = (id: string) => ({ type: 'layer' as const, id });
function makeGroupedRole() {
  return makeRoleDocument({
    decorations: ['a', 'b', 'c', 'outside'].map(id => makeDecorationLayer(id)),
    groups: [
      makeDecorationGroup('child', { members: [leaf('a'), leaf('b')] }),
      makeDecorationGroup('root', { members: [{ type: 'group', id: 'child' }, leaf('c'), leaf(HEAD_LAYER_ID)] })
    ]
  });
}

describe('collaboration group presentation projection', () => {
  it.each(['standard', 'slots', 'compact'])('retains ordering while merging group, HEAD and layer fields (%s)', mode => {
    const author = new Y.Doc();
    const peer = new Y.Doc();
    try {
      if (mode !== 'standard') {
        for (const doc of [author, peer]) enablePlacementSlots(doc, mode === 'compact');
      }
      replaceYDocFromRole(author, makeGroupedRole());
      const sync = () => Y.applyUpdate(peer, Y.encodeStateAsUpdate(author, Y.encodeStateVector(peer)));
      sync();
      const read = createRoleProjection(peer);
      const before = read();
      const undo = createRoleUndoManager(author);
      const { meta, decorations, groups } = getRoleYRoots(author);
      const root = groups.get('root')!;
      const child = groups.get('child')!;
      const head = meta.get('headLayer') as Y.Map<unknown>;
      try {
        undo.beginTaggedTransaction('visibility');
        author.transact(() => {
          root.set('name', 'renamed');
          root.set('visible', false);
          child.set('visible', false);
          head.set('visible', false);
          decorations.get('a')!.set('visible', false);
        }, LOCAL_YJS_ORIGIN);
        undo.endTaggedTransaction();
        sync();
        decorations.get('outside')!.set('x', 10);
        sync();
        const hidden = read();
        expect(hidden).toEqual(yDocToRoleDocument(peer));
        expect(hidden.layerOrder).toBe(before.layerOrder);
        expect(hidden.groups[1].members).toBe(before.groups[1].members);
        expect(hidden.groups[1]).toMatchObject({ name: 'renamed', visible: false });
        expect(hidden.headLayer.visible).toBe(false);
        expect(undo.undoByTxId('visibility')).toBe('applied');
        sync();
        expect(read()).toEqual(yDocToRoleDocument(peer));
        expect(read().groups[1]).toMatchObject({ name: 'root', visible: true });
        expect(read().decorations.find(layer => layer.id === 'outside')?.x).toBe(10);
        expect(undo.redoByTxId('visibility')).toBe('applied');
        sync();
        expect(read()).toEqual(hidden);
      } finally {
        undo.destroy();
      }
    } finally {
      peer.destroy();
      author.destroy();
    }
  });

  it('rebuilds groups when scalar changes share a queue with structural changes', () => {
    const doc = new Y.Doc();
    try {
      replaceYDocFromRole(doc, makeGroupedRole());
      const read = createRoleProjection(doc);
      const before = read();
      const { groups } = getRoleYRoots(doc);
      const child = groups.get('child')!;
      child.set('visible', false);
      const members = child.get('members') as Y.Map<string>;
      members.set(memberKey(leaf('outside')), 'a0');
      const changed = read();
      expect(changed).toEqual(yDocToRoleDocument(doc));
      expect(changed.groups[0].members).not.toBe(before.groups[0].members);
      expect(changed.groups[0].members).toContainEqual(leaf('outside'));
      const root = groups.get('root')!;
      root.set('name', 'stale');
      const replacement = makeGroupedRole();
      replacement.groups[1] = { ...replacement.groups[1], name: 'replacement' };
      replaceYDocFromRole(doc, replacement);
      expect(read()).toEqual(yDocToRoleDocument(doc));
      expect(read().groups[1].name).toBe('replacement');
    } finally {
      doc.destroy();
    }
  });
});
