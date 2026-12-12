import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { ungroupInRole } from '../editor/editorGroupMutations';
import {
  applyRoleDiffToYDoc, createRoleProjection, getRoleYRoots, LOCAL_YJS_ORIGIN,
  replaceYDocFromRole, yDocToRoleDocument
} from './roleYjsSchema';

function group(id: string, layers: string, children = '') {
  return makeDecorationGroup(id, {
    members: [
      ...[...layers].map(id => ({ type: 'layer' as const, id })),
      ...[...children].map(id => ({ type: 'group' as const, id }))
    ]
  });
}

it.each([false, true])('ignores stale member removal after deletion (recreated: %s)', recreated => {
  const doc = new Y.Doc();
  replaceYDocFromRole(doc, makeRoleDocument({
    decorations: [...'abc'].map(id => makeDecorationLayer(id)), groups: [group('A', 'abc')]
  }));
  const before = yDocToRoleDocument(doc);
  const removed = { ...before, decorations: before.decorations.filter(d => d.id !== 'a'),
    layerOrder: before.layerOrder.filter(id => id !== 'a'), groups: [group('A', 'bc')] };
  applyRoleDiffToYDoc(doc, before, removed, 'remote');
  if (recreated) applyRoleDiffToYDoc(doc, removed, { ...before }, 'remote');
  const expected = yDocToRoleDocument(doc);
  const changed = applyRoleDiffToYDoc(doc, before, { ...before, groups: [group('A', 'bc')] });
  expect(yDocToRoleDocument(doc)).toEqual(expected);
  expect(changed).toBe(false);
  doc.destroy();
});

it('does not write another update for the same member reorder', () => {
  const doc = new Y.Doc();
  replaceYDocFromRole(doc, makeRoleDocument({
    decorations: [...'abc'].map(id => makeDecorationLayer(id)), groups: [group('A', 'abc')]
  }));
  const before = yDocToRoleDocument(doc);
  const sorted = { ...before, groups: [group('A', 'cab')] };
  expect(applyRoleDiffToYDoc(doc, before, sorted, 'remote')).toBe(true);
  const state = Y.encodeStateVector(doc);
  expect(applyRoleDiffToYDoc(doc, before, sorted)).toBe(false);
  expect(Y.encodeStateVector(doc)).toEqual(state);
  doc.destroy();
});

it('does not attach a newly inserted layer to a dangling membership from a deleted layer', () => {
  const doc = new Y.Doc();
  replaceYDocFromRole(doc, makeRoleDocument({
    decorations: [...'abc'].map(id => makeDecorationLayer(id)), groups: [group('A', 'abc')]
  }));
  getRoleYRoots(doc).decorations.delete('a');
  const before = yDocToRoleDocument(doc);
  expect(before.groups).toEqual([group('A', 'bc')]);
  const next = { ...before, decorations: [...before.decorations, makeDecorationLayer('a')],
    layerOrder: [...before.layerOrder, 'a'] };
  applyRoleDiffToYDoc(doc, before, next);
  expect(yDocToRoleDocument(doc).groups).toEqual(before.groups);
  doc.destroy();
});

function mergeOffline(left: ReturnType<typeof group>[], right: ReturnType<typeof group>[]) {
  const a = new Y.Doc(), b = new Y.Doc(), restored = new Y.Doc();
  replaceYDocFromRole(a, makeRoleDocument({
    decorations: [...'abcdxy'].map(id => makeDecorationLayer(id)),
    groups: [group('B', 'cd'), group('A', 'ab'), group('C', 'xy')]
  }));
  const seed = Y.encodeStateAsUpdate(a);
  const vector = Y.encodeStateVector(a);
  Y.applyUpdate(b, seed);
  const role = yDocToRoleDocument(a);
  applyRoleDiffToYDoc(a, role, { ...role, groups: left });
  applyRoleDiffToYDoc(b, role, { ...role, groups: right });
  const first = Y.encodeStateAsUpdate(a, vector);
  const second = Y.encodeStateAsUpdate(b, vector);
  Y.applyUpdate(a, second);
  Y.applyUpdate(b, first);
  Y.applyUpdate(restored, Y.mergeUpdates([second, first, seed, second]));
  const merged = yDocToRoleDocument(a);
  expect(yDocToRoleDocument(b)).toEqual(merged);
  expect(yDocToRoleDocument(restored)).toEqual(merged);
  a.destroy();
  b.destroy();
  return restored;
}

it('keeps the same parent across reorder, reload, ungroup and local undo/redo', () => {
  const doc = mergeOffline(
    [group('B', 'cd'), group('A', 'abx')],
    [group('B', 'cdx'), group('A', 'ab')]
  );
  const roots = getRoleYRoots(doc);
  const read = createRoleProjection(doc);
  const initial = read();
  expect(initial.groups).toEqual([group('B', 'cd'), group('A', 'abx')]);
  applyRoleDiffToYDoc(doc, initial, { ...initial, groups: [...initial.groups].reverse() });
  const sorted = read();
  expect(sorted.groups).toEqual([...initial.groups].reverse());
  const undo = new Y.UndoManager(roots.groups, { trackedOrigins: new Set([LOCAL_YJS_ORIGIN]) });
  const next = structuredClone(sorted);
  ungroupInRole(next, 'A');
  applyRoleDiffToYDoc(doc, sorted, next);
  expect(read().groups).toEqual([group('B', 'cd')]);
  undo.undo();
  expect(read().groups).toEqual(sorted.groups);
  undo.redo();
  const restored = new Y.Doc();
  Y.applyUpdate(restored, Y.encodeStateAsUpdate(doc));
  expect(yDocToRoleDocument(restored).groups).toEqual(next.groups);
  restored.destroy();
  doc.destroy();
});

it('does not let a group with deleted siblings hide a valid membership', () => {
  const doc = mergeOffline(
    [group('B', 'cd'), group('A', 'abx')],
    [group('B', 'cdx'), group('A', 'ab')]
  );
  const { decorations } = getRoleYRoots(doc);
  decorations.delete('a');
  decorations.delete('b');
  expect(yDocToRoleDocument(doc).groups).toEqual([group('B', 'cdx')]);
  const restored = new Y.Doc();
  Y.applyUpdate(restored, Y.encodeStateAsUpdate(doc));
  expect(yDocToRoleDocument(restored).groups).toEqual([group('B', 'cdx')]);
  restored.destroy();
  doc.destroy();
});

it('allows a deliberate move to a previously losing parent of a nested group', () => {
  const child = group('C', 'xy');
  const doc = mergeOffline(
    [group('B', 'cd'), group('A', 'ab', 'C'), child],
    [group('B', 'cd', 'C'), group('A', 'ab'), child]
  );
  const role = yDocToRoleDocument(doc);
  expect(role.groups).toEqual([group('B', 'cd'), group('A', 'ab', 'C'), child]);
  const next = { ...role, groups: [group('B', 'cd', 'C'), group('A', 'ab'), child] };
  applyRoleDiffToYDoc(doc, role, next);
  expect(yDocToRoleDocument(doc)).toEqual(next);
  doc.destroy();
});

it('breaks a concurrent nesting cycle without dropping either group or reviving the rejected edge', () => {
  const child = group('C', 'xy');
  const doc = mergeOffline(
    [group('B', 'cd'), group('A', 'ab', 'B'), child],
    [group('B', 'cd', 'A'), group('A', 'ab'), child]
  );
  const role = yDocToRoleDocument(doc);
  expect(role.groups).toEqual([group('B', 'cd'), group('A', 'ab', 'B'), child]);
  const next = { ...role, groups: [group('B', 'cd'), group('A', 'ab'), child] };
  applyRoleDiffToYDoc(doc, role, next);
  expect(yDocToRoleDocument(doc)).toEqual(next);
  doc.destroy();
});
