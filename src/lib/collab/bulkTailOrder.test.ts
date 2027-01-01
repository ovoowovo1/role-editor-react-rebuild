import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { generateNKeysBetween } from './fractionalIndex';
import { localOrderUpdates } from './role-yjs/orderKeys';
import { writeDecorationMap } from './role-yjs/writeContext';
import { createRoleUndoManager } from './roleUndo';
import { applyRoleDiffToYDoc, getRoleYRoots, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';

function orderKeys(doc: Y.Doc, ids: string[]) {
  const { decorations } = getRoleYRoots(doc);
  return ids.map(id => decorations.get(id)?.get('orderKey'));
}

function seed(depth: number, prefix: boolean, grouped: boolean) {
  const doc = new Y.Doc();
  doc.clientID = 101;
  replaceYDocFromRole(
    doc,
    makeRoleDocument({
      decorations: [makeDecorationLayer('existing')],
      layerOrder: [HEAD_LAYER_ID, 'existing'],
      groups: grouped ? [makeDecorationGroup('fixed', { members: [{ type: 'layer', id: 'existing' }] })] : []
    })
  );
  const tail = prefix ? '0'.repeat(depth) + '1' : 'z'.repeat(depth);
  const { meta, decorations } = getRoleYRoots(doc);
  const edge = prefix ? meta.get('headLayer') : decorations.get('existing');
  if (!(edge instanceof Y.Map)) throw new Error('Missing seeded edge');
  edge.set('orderKey', tail);
  return { doc, tail, update: Y.encodeStateAsUpdate(doc) };
}

function addAtEdge(doc: Y.Doc, ids: string[], prefix: boolean) {
  const before = yDocToRoleDocument(doc);
  const added = ids.map(id => makeDecorationLayer(id));
  const previousOrder = before.layerOrder ?? [];
  expect(
    applyRoleDiffToYDoc(doc, before, {
      ...before,
      decorations: prefix ? [...added, ...before.decorations] : [...before.decorations, ...added],
      layerOrder: prefix ? [...ids, ...previousOrder] : [...previousOrder, ...ids],
      updatedAt: '2026-12-19T00:00:00.000Z'
    })
  ).toBe(true);
}

describe.each([
  { prefix: false, grouped: false },
  { prefix: true, grouped: false },
  { prefix: false, grouped: true },
  { prefix: true, grouped: true }
])('batch insertion at an edge ($prefix prefix, $grouped grouped)', ({ prefix, grouped }) => {
  const bounds = (edge: string): [string | null, string | null] => (prefix ? [null, edge] : [edge, null]);
  const spread = (ids: string[]) => (prefix ? [...ids, HEAD_LAYER_ID, 'existing'] : [HEAD_LAYER_ID, 'existing', ...ids]);
  it('uses ordinary keys on a shallow edge', () => {
    const { doc, tail } = seed(4, prefix, grouped);
    addAtEdge(doc, ['new-a', 'new-b'], prefix);
    expect(orderKeys(doc, ['new-a', 'new-b'])).toEqual(generateNKeysBetween(...bounds(tail), 2));
    doc.destroy();
  });

  it.each([false, true])('converges with ordinary keys and preserves only the local undo (%s reversed)', reverse => {
    const { doc: initial, tail, update } = seed(10, prefix, grouped);
    const replicas = Array.from({ length: 4 }, (_, i) => {
      const doc = new Y.Doc();
      doc.clientID = 201 + i;
      Y.applyUpdate(doc, update);
      return doc;
    });
    const [local, ordinary, first, second] = replicas;
    const localIds = ['local-a', 'local-b'];
    const ordinaryIds = ['ordinary-a', 'ordinary-b'];
    const undo = createRoleUndoManager(local);
    undo.beginTaggedTransaction('paste');
    addAtEdge(local, localIds, prefix);
    undo.stopCapturing();
    undo.endTaggedTransaction();
    expect(orderKeys(local, localIds)).not.toEqual(generateNKeysBetween(...bounds(tail), localIds.length));

    // Model an older client inserting with the original fractional allocator.
    const { decorations } = getRoleYRoots(ordinary);
    ordinary.transact(() => {
      const keys = generateNKeysBetween(...bounds(tail), ordinaryIds.length);
      ordinaryIds.forEach((id, index) => {
        const entry = new Y.Map<unknown>();
        writeDecorationMap(entry, makeDecorationLayer(id), keys[index]);
        decorations.set(id, entry);
      });
    });
    const vector = Y.encodeStateVector(initial);
    const one = Y.encodeStateAsUpdate(local, vector);
    const two = Y.encodeStateAsUpdate(ordinary, vector);
    Y.applyUpdate(local, two, 'remote');
    for (const message of reverse ? [two, one] : [one, two]) Y.applyUpdate(first, message);
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));

    const current = yDocToRoleDocument(local);
    expect(current.groups).toEqual(yDocToRoleDocument(initial).groups);
    expect(yDocToRoleDocument(first)).toEqual(current);
    expect(yDocToRoleDocument(second)).toEqual(current);
    expect(current.layerOrder?.filter(id => localIds.includes(id))).toEqual(localIds);
    expect(current.layerOrder?.filter(id => ordinaryIds.includes(id))).toEqual(ordinaryIds);
    expect(yDocToRoleDocument(local).layerOrder?.filter(id => ![...localIds, ...ordinaryIds].includes(id))).toEqual([HEAD_LAYER_ID, 'existing']);
    const edge = prefix ? getRoleYRoots(local).meta.get('headLayer') : getRoleYRoots(local).decorations.get('existing');
    expect(edge instanceof Y.Map && edge.get('orderKey')).toBe(tail);

    expect(undo.undoByTxId('paste')).toBe('applied');
    expect(yDocToRoleDocument(local).layerOrder).toEqual(spread(ordinaryIds));
    expect(undo.redoByTxId('paste')).toBe('applied');
    expect(yDocToRoleDocument(local).layerOrder).toEqual(current.layerOrder);
    Y.applyUpdate(first, Y.encodeStateAsUpdate(local, Y.encodeStateVector(first)));
    expect(yDocToRoleDocument(first)).toEqual(yDocToRoleDocument(local));
    for (const replica of [initial, ...replicas]) replica.destroy();
  });
});

it.each([
  {
    remote: [
      ['a', 'z0'],
      ['b', 'zzzzzzzzzz'],
      ['remote', 'zzzzzzzzzzV']
    ],
    reason: 'remote addition'
  },
  { remote: [['a', 'z0']], reason: 'remote deletion' },
  {
    remote: [
      ['a', 'zzzzzzzzzzz'],
      ['b', 'zzzzzzzzzz']
    ],
    reason: 'remote reorder'
  }
])('keeps the original planner fallback after $reason', ({ remote }) => {
  const before = ['a', 'b'];
  const after = ['a', 'b', 'x', 'y'];
  const current = new Map(remote.map(([id, key]) => [id, key] as const));
  expect(localOrderUpdates(before, after, current, 'edge-batch')).toEqual(localOrderUpdates(before, after, current));
});
