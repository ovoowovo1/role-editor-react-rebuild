import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { stampDeferredGroupMembers } from './ungroupIntent';

it.each([false, true])('keeps live and deleted promotion anchors in their original order (large parent=%s)', large => {
  const doc = new Y.Doc();
  doc.clientID = 101;
  try {
    const groups = doc.getMap<Y.Map<unknown>>('groups');
    const create = (id: string, entries: string[]) => {
      const group = new Y.Map<unknown>();
      const members = new Y.Map<string>();
      for (const key of entries) members.set(key, 'V');
      group.set('members', members);
      groups.set(id, group);
      return { group, members };
    };
    const latent = create('latent', ['l:x', 'l:y', 'l:z']);
    const first = create('first', large ? ['l:a', 'l:b', 'l:c', 'l:d'] : []);
    const second = create('second', []);
    const unrelated = create('unrelated', ['l:z']);
    function requireEdge(map: Y.Map<string>, key: string): Y.Item {
      const value = map._map.get(key);
      if (!value) throw new Error('Expected a member edge for ' + key);
      return value;
    }
    const start = Y.getState(doc.store, doc.clientID);
    first.members.set('l:x', 'F');
    const deleted = requireEdge(first.members, 'l:x');
    first.members.delete('l:x');
    second.members.set('l:x', 'K');
    const moved = requireEdge(second.members, 'l:x');
    second.members.set('l:y', 'V');
    const y = requireEdge(second.members, 'l:y');
    const marker = Y.createID(doc.clientID, Y.getState(doc.store, doc.clientID));
    unrelated.members.set('l:z', 'K'); // A later edit must never become an anchor.
    const identity = (item: Y.Item) => `${item.id.client.toString(36)}:${item.id.clock.toString(36)}`;
    doc.transact(() => stampDeferredGroupMembers(latent.group, groups.values(), [
      { generation: 'a:1', start, marker }
    ]));
    expect(latent.group.get('!d.l:x')).toBe([
      identity(requireEdge(latent.members, 'l:x')), identity(deleted), identity(moved)
    ].join('/'));
    expect(latent.group.get('!d.l:y')).toBe([identity(requireEdge(latent.members, 'l:y')), identity(y)].join('/'));
    expect(latent.group.has('!d.l:z')).toBe(false);
  } finally { doc.destroy(); }
});
