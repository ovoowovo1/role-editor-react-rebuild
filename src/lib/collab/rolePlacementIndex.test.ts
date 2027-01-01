import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { indexedPlacements } from './rolePlacementIndex';
import { createLocalPlacementFrontier, enablePlacementSlots, initializeRecreatedPlacement, setPlacement } from './rolePlacementSlots';
import { createRoleUndoManager } from './roleUndo';
import { getRoleYRoots, LOCAL_YJS_ORIGIN, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';

it('shows a slot mutation to early observers and nested synchronous readers', () => {
  const doc = new Y.Doc();
  const root = doc.getMap<Y.Map<unknown>>('fixture');
  const entity = new Y.Map<unknown>();
  root.set('x', entity);
  const parents = () =>
    indexedPlacements(root)
      .get('x')
      ?.map(p => p.parent) ?? [];
  const observed: Array<ReturnType<typeof parents>> = [];
  doc.on('beforeObserverCalls', () => {
    observed.push(parents());
  });
  let watchNext = true;
  entity.observe(() => {
    if (watchNext) {
      watchNext = false;
      // This writes in a subsequent transaction during cleanup of the first.
      doc.transact(() => {
        setPlacement(doc, entity, 'B');
        expect(parents()).toEqual(['B']);
      });
    }
  });
  try {
    expect(parents()).toEqual([]);
    doc.transact(() => {
      setPlacement(doc, entity, 'A');
      expect(parents()).toEqual(['A']);
    });
    expect(parents()).toEqual(['B']);
    expect(observed).toEqual([['A'], ['B']]);
    entity.delete('placement:' + doc.clientID);
    expect(parents()).toEqual([]);
  } finally {
    doc.destroy();
  }
});

it('tracks remote recreation, deletion and same-ID group and layer identity across full import Undo/Redo', () => {
  const writer = new Y.Doc(),
    reader = new Y.Doc();
  for (const doc of [writer, reader]) enablePlacementSlots(doc, true);
  const seed = makeRoleDocument({
    decorations: ['x', 'a', 'b'].map(id => makeDecorationLayer(id)),
    groups: [makeDecorationGroup('group', { members: ['a', 'b'].map(id => ({ type: 'layer', id })) })]
  });
  const send = () => Y.applyUpdate(reader, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(reader)), 'peer');
  const check = (doc: Y.Doc, hasRootClaim: boolean) => {
    const { decorations } = getRoleYRoots(doc);
    const index = indexedPlacements(decorations);
    expect(index.has('x')).toBe(hasRootClaim);
    expect(yDocToRoleDocument(doc).decorations.find(d => d.id === 'x')?.x).toBe(42);
  };
  try {
    replaceYDocFromRole(writer, seed);
    send();
    indexedPlacements(getRoleYRoots(reader).decorations);
    const undo = createRoleUndoManager(writer);
    const roots = getRoleYRoots(writer);
    writer.transact(() => {
      const replacement = roots.decorations.get('x')!.clone();
      replacement.set('x', 42);
      roots.decorations.delete('x');
      roots.decorations.set('x', replacement);
      setPlacement(writer, replacement, null);
    }, LOCAL_YJS_ORIGIN);
    send();
    for (const doc of [writer, reader]) check(doc, true);
    const previousRoot = getRoleYRoots(reader).decorations;
    replaceYDocFromRole(writer, yDocToRoleDocument(writer));
    send();
    expect(getRoleYRoots(reader).decorations).not.toBe(previousRoot);
    check(reader, false);
    undo.undo();
    send();
    check(reader, true);
    undo.redo();
    send();
    check(reader, false);
    getRoleYRoots(writer).decorations.delete('x');
    send();
    expect(indexedPlacements(getRoleYRoots(reader).decorations).has('x')).toBe(false);
    expect(yDocToRoleDocument(reader).decorations.some(d => d.id === 'x')).toBe(false);
  } finally {
    writer.destroy();
    reader.destroy();
  }
});

it('retains the warmed index across duplicate and out-of-order dependent packets', () => {
  const a = new Y.Doc(),
    b = new Y.Doc(),
    late = new Y.Doc();
  const docs = [a, b, late];
  const roots = docs.map(doc => doc.getMap<Y.Map<unknown>>('layers'));
  const starts = Y.encodeStateVector(a);
  const one = new Y.Map<unknown>();
  const two = new Y.Map<unknown>();
  roots[0].set('x', one);
  setPlacement(a, one, 'original');
  const first = Y.encodeStateAsUpdate(a, starts);
  const afterFirst = Y.encodeStateVector(a);
  roots[0].set('x', two);
  setPlacement(a, two, 'new');
  const second = Y.encodeStateAsUpdate(a, afterFirst);
  const afterSecond = Y.encodeStateVector(a);
  setPlacement(a, two, 'new-next-parent');
  const third = Y.encodeStateAsUpdate(a, afterSecond);
  const active = (i: number) =>
    indexedPlacements(roots[i])
      .get('x')
      ?.map(p => p.parent) ?? [];
  try {
    expect(active(1)).toEqual([]);
    Y.applyUpdate(b, third, 'arrival');
    expect(active(1)).toEqual([]);
    Y.applyUpdate(b, first, 'arrival');
    // The later packet may already carry a delete set for the first entity.
    // Compare to the receiver's raw CRDT, not an assumed intermediate shape.
    const raw = roots[1].get('x');
    expect(active(1)).toEqual(raw && raw.has('placement:' + a.clientID) ? ['original'] : []);
    Y.applyUpdate(b, second, 'arrival');
    Y.applyUpdate(b, first, 'duplicate');
    expect(active(1)).toEqual(['new-next-parent']);
    Y.applyUpdate(late, Y.encodeStateAsUpdate(a), 'snapshot');
    expect(active(2)).toEqual(active(1));
    expect(Y.encodeStateVector(b)).toEqual(Y.encodeStateVector(a));
    expect(Y.encodeStateAsUpdate(b)).toEqual(Y.encodeStateAsUpdate(a));
  } finally {
    for (const doc of docs) doc.destroy();
  }
});

it('uses a shorter opaque key for new compact slots but retains tombstoned decimal registers', () => {
  const source = new Y.Doc(),
    replica = new Y.Doc();
  const roots = source.getMap<Y.Map<unknown>>('layers');
  const existing = new Y.Map<unknown>(),
    newEntity = new Y.Map<unknown>();
  // The fixed larger values exercise the same encoded widths as random
  // browser author IDs instead of relying on fixture IDs of 1-3 digits.
  source.clientID = 4_000_000_000;
  const decimalKey = 'placement:' + source.clientID;
  try {
    roots.set('existing', existing);
    roots.set('new', newEntity);
    setPlacement(source, existing, null);
    expect(existing.has(decimalKey)).toBe(true);
    existing.delete(decimalKey);
    expect(existing.has(decimalKey)).toBe(false);
    enablePlacementSlots(source, true);
    setPlacement(source, existing, 'old-register');
    setPlacement(source, newEntity, 'new-register');
    const stored = indexedPlacements(roots);
    const compactKey = stored.get('new')?.[0].slot;
    expect(stored.get('existing')?.[0].slot).toBe(decimalKey);
    expect(compactKey).toMatch(/^placement:~[\w-]+$/);
    expect(compactKey!.length).toBeLessThan(decimalKey.length);
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(source), 'remote');
    expect(indexedPlacements(replica.getMap<Y.Map<unknown>>('layers')).get('new')).toEqual(stored.get('new'));
    expect(newEntity.has(decimalKey)).toBe(false);
  } finally {
    source.destroy();
    replica.destroy();
  }
});

it('keeps every batched placement sequence equal to the full document frontier', () => {
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  doc.clientID = 4_000_000_001;
  peer.clientID = 4_000_000_002;
  try {
    peer.getMap('history').set('one', 1);
    peer.getMap('history').set('two', 2);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
    enablePlacementSlots(doc, true);
    const entities = doc.getMap<Y.Map<unknown>>('entities');
    const expected = () => 1 + [...Y.decodeStateVector(Y.encodeStateVector(doc)).values()].reduce((sum, clock) => sum + clock, 0);
    doc.transact(() => {
      const frontier = createLocalPlacementFrontier(doc);
      for (let i = 0; i < 30; i++) {
        const entity = new Y.Map<unknown>();
        entities.set(String(i), entity);
        expect(frontier()).toBe(expected());
        if (i % 2) {
          const before = expected();
          initializeRecreatedPlacement(doc, entity, 'parent', frontier);
          expect(
            indexedPlacements(entities)
              .get(String(i))
              ?.some(p => p.sequence === before + 1)
          ).toBe(true);
        } else {
          const next = expected();
          setPlacement(doc, entity, 'parent', undefined, frontier());
          expect(indexedPlacements(entities).get(String(i))?.[0].sequence).toBe(next);
        }
        expect(frontier()).toBe(expected());
      }
      const last = entities.get('29');
      if (!last) throw new Error('Missing recreated entity');
      last.set('placement:older-peer', [1_000_000, null]);
      setPlacement(doc, last, 'new-parent', undefined, frontier());
      expect(
        indexedPlacements(entities)
          .get('29')
          ?.some(p => p.sequence === 1_000_001)
      ).toBe(true);
      expect(frontier()).toBe(expected());
    });
  } finally {
    doc.destroy();
    peer.destroy();
  }
});
