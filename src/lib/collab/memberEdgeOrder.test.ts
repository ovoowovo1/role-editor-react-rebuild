import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { HEAD_LAYER_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { reorderBaseEditorLayersImmutable } from '../editor/editorLayerDrag';
import { generateNKeysBetween, tryDenseLayerBoundedBatch } from './fractionalIndex';
import { createRoleUndoManager } from './roleUndo';
import { applyRoleDiffToYDoc, getRoleYRoots, yDocToRoleDocument as read, replaceYDocFromRole } from './roleYjsSchema';

const groupId = 'fixed';
const oldIds = ['first', 'last'];
const theirs = ['peer-a', 'peer-b'];
const member = (id: string) => ({ type: 'layer' as const, id });
function members(doc: Y.Doc): Y.Map<string> {
  const map = getRoleYRoots(doc).groups.get(groupId)?.get('members');
  if (!(map instanceof Y.Map)) throw new Error('Missing member map');
  return map;
}

function join(doc: Y.Doc, ids: string[], front: boolean, bounded: boolean) {
  const before = read(doc);
  const target = front !== bounded ? oldIds[0] : oldIds[1];
  const after = reorderBaseEditorLayersImmutable(before, ITEM_ROW_PREFIX + ids[0], ITEM_ROW_PREFIX + target, ids, {
    intent: 'join-group',
    placement: front ? 'before' : 'after'
  });
  if (!after) throw new Error('Invalid test reorder');
  expect(applyRoleDiffToYDoc(doc, before, after)).toBe(true);
  expect(read(doc).groups).toEqual(after.groups);
}

it.each([2, 24, 32].flatMap(count => [true, false].flatMap(front => [true, false].map(bounded => ({ count, front, bounded })))))(
  'preserves $count offline group joins ($front front, $bounded bounded)',
  ({ count, front, bounded }) => {
    const ours = Array.from({ length: count }, (_, i) => `own-${i}`);
    const ids = [...oldIds, ...ours, ...theirs];
    const initial = new Y.Doc();
    initial.clientID = 101;
    replaceYDocFromRole(
      initial,
      makeRoleDocument({
        decorations: ids.map(id => makeDecorationLayer(id)),
        layerOrder: [HEAD_LAYER_ID, ...ids],
        groups: [makeDecorationGroup(groupId, { members: oldIds.map(member) })]
      })
    );
    const left = bounded ? (front ? 'GN' + 'z'.repeat(14) + '1' : 'G') : front ? null : 'zzzzzzzzzz';
    const right = bounded ? (front ? 'GO' : 'G' + '0'.repeat(14) + '1') : front ? '0000000001' : null;
    const anchors = bounded
      ? ([
          [oldIds[0], left!],
          [oldIds[1], right!]
        ] as const)
      : ([[front ? oldIds[0] : oldIds[1], (left ?? right)!]] as const);
    for (const [id, key] of anchors) members(initial).set('l:' + id, key);
    const seed = Y.encodeStateAsUpdate(initial);
    const [local, ordinary, early, late, rebuild] = Array.from({ length: 5 }, (_, i) => {
      const replica = new Y.Doc();
      replica.clientID = i + 201;
      Y.applyUpdate(replica, seed);
      return replica;
    });
    const history = createRoleUndoManager(local);
    history.beginTaggedTransaction('offline batch');
    join(local, ours, front, bounded);
    history.stopCapturing();
    history.endTaggedTransaction();
    const legacyKeys = generateNKeysBetween(left, right, theirs.length);
    expect(ours.map(id => members(local).get('l:' + id))).not.toEqual(generateNKeysBetween(left, right, ours.length));
    for (const [id, key] of anchors) expect(members(local).get('l:' + id)).toBe(key);

    // Model the older client's allocator while preserving the actual drag's
    // layer-order effects. The mixed-version peer contributes ordinary keys.
    ordinary.transact(() => {
      join(ordinary, theirs, front, bounded);
      theirs.forEach((id, index) => {
        members(ordinary).set('l:' + id, legacyKeys[index]);
      });
    });
    const vector = Y.encodeStateVector(initial);
    const a = Y.encodeStateAsUpdate(local, vector);
    const b = Y.encodeStateAsUpdate(ordinary, vector);
    for (const [doc, sequence] of [
      [early, [a, b]],
      [late, [b, a]]
    ] as const) {
      for (const update of sequence) Y.applyUpdate(doc, update);
    }
    Y.applyUpdate(local, b, 'remote');
    Y.applyUpdate(rebuild, Y.encodeStateAsUpdate(early));
    const merged = read(local);
    for (const doc of [early, late, rebuild]) expect(read(doc)).toEqual(merged);
    const ordered = merged.groups?.[0].members.map(item => item.id);
    expect(ordered?.filter(id => ours.includes(id))).toEqual(ours);
    expect(ordered?.filter(id => theirs.includes(id))).toEqual(theirs);
    expect(ordered?.filter(id => oldIds.includes(id))).toEqual(oldIds);

    expect(history.undoByTxId('offline batch')).toBe('applied');
    const remaining = bounded ? [oldIds[0], ...theirs, oldIds[1]] : front ? [...theirs, ...oldIds] : [...oldIds, ...theirs];
    expect(read(local).groups?.[0].members).toEqual(remaining.map(member));
    expect(history.redoByTxId('offline batch')).toBe('applied');
    expect(read(local).groups?.[0].members).toEqual(merged.groups?.[0].members);
    Y.applyUpdate(late, Y.encodeStateAsUpdate(local, Y.encodeStateVector(late)));
    expect(read(late)).toEqual(read(local));
    for (const doc of [initial, local, ordinary, early, late, rebuild]) doc.destroy();
  }
);

it('leaves mildly squeezed imported gaps on the ordinary batch allocator', () => {
  expect(tryDenseLayerBoundedBatch('GNzzzzzzzz1', 'GO', 2)).toBeUndefined();
  expect(tryDenseLayerBoundedBatch('G', 'G0000000001', 2)).toBeUndefined();
});
