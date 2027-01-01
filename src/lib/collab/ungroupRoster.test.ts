import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { createRoleProjection, getRoleYRoots, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';
import {
  commitUngroupAcks,
  createHistoricalReplayFloorLookup,
  hasActiveDeferredReveal,
  latestUngroupAcks,
  liveUngroupIntents,
  needsRootExit,
  recordDeferredVisibility,
  recordUngroupIntent,
  UNGROUP_INTENTS
} from './ungroupIntent';

it('checks each author’s roster independently and only acknowledges once', () => {
  const earlier = new Y.Doc();
  const author = new Y.Doc();
  earlier.clientID = 10;
  author.clientID = 90;
  const [a, b, c, d] = [Y.createID(6, 31), Y.createID(7, 31), Y.createID(8, 100), Y.createID(7, 100)];
  try {
    recordUngroupIntent(earlier, 'h:1', 0, [a, c]);
    recordUngroupIntent(earlier, 'h:2', 0, [b]);
    recordUngroupIntent(earlier, 'h:3', 0, [d]);
    Y.applyUpdate(author, Y.encodeStateAsUpdate(earlier));

    const acks = latestUngroupAcks(author, [Y.createID(6, 100), b, c, b], 12);
    expect(acks).toEqual([
      { key: 'a:0/2i', clock: 12 },
      { key: 'a:1/2i', clock: 12 }
    ]);
    commitUngroupAcks(author, acks);
    expect(latestUngroupAcks(author, [a, b, c, d], 19)).toEqual([{ key: 'a:2/2i', clock: 19 }]);
    expect(latestUngroupAcks(author, [Y.createID(9, 100)], 20)).toEqual([]);
  } finally {
    earlier.destroy();
    author.destroy();
  }
});

it('rechecks indexed deferred reveal markers after active intents change and peer visibility writes', () => {
  const seed = new Y.Doc();
  const peer = new Y.Doc();
  seed.clientID = 171;
  peer.clientID = 172;
  try {
    replaceYDocFromRole(
      seed,
      makeRoleDocument({
        decorations: ['active', 'stale', 'missing'].map(id => makeDecorationLayer(id, { visible: false }))
      })
    );
    const { decorations } = getRoleYRoots(seed);
    const intents = seed.getArray<string>(UNGROUP_INTENTS);
    const active = decorations.get('active');
    const stale = decorations.get('stale');
    const missing = decorations.get('missing');
    if (!active || !stale || !missing) throw new Error('Missing seeded decorations');
    const visibilityItem = (entity: Y.Map<unknown>) => {
      const visible = entity._map.get('visible');
      if (!visible) throw new Error('Missing visibility item');
      return visible;
    };
    seed.transact(() => {
      for (let i = 0; i < 20; i++) recordUngroupIntent(seed, 'generation-' + i, Y.getState(seed.store, seed.clientID));
      recordUngroupIntent(seed, 'generation-19', Y.getState(seed.store, seed.clientID));
      recordDeferredVisibility(active, 'generation-19', visibilityItem(active));
      recordDeferredVisibility(stale, 'generation-19', visibilityItem(stale));
      stale.set('visible', true);
      stale.set('visible', false);
      recordDeferredVisibility(missing, 'absent-generation', visibilityItem(missing));
    });
    const read = createRoleProjection(seed);
    const assertVisibility = (expected: boolean) => {
      const raw = Y.encodeStateAsUpdate(seed);
      expect(read().decorations.map(layer => layer.visible)).toEqual([expected, false, false]);
      expect(yDocToRoleDocument(seed)).toEqual(read());
      expect([active, stale, missing].map(entity => hasActiveDeferredReveal(entity))).toEqual([expected, false, false]);
      expect(Y.encodeStateAsUpdate(seed)).toEqual(raw);
    };
    assertVisibility(true);
    intents.delete(20, 1);
    assertVisibility(true);
    intents.delete(19, 1);
    assertVisibility(false);
    recordUngroupIntent(seed, 'generation-19', Y.getState(seed.store, seed.clientID));
    assertVisibility(true);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(seed));
    expect(yDocToRoleDocument(peer)).toEqual(read());
    const remote = getRoleYRoots(peer).decorations.get('active');
    if (!remote) throw new Error('Missing peer decoration');
    remote.set('visible', true);
    remote.set('visible', false);
    Y.applyUpdate(seed, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(seed)));
    assertVisibility(false);
  } finally {
    seed.destroy();
    peer.destroy();
  }
});

it('uses the lowest live historical acknowledgement independently for each author and generation', () => {
  const doc = new Y.Doc();
  doc.clientID = 125;
  try {
    recordUngroupIntent(doc, 'shared', 0);
    recordUngroupIntent(doc, 'shared', 0);
    recordUngroupIntent(doc, 'other', 0);
    const [first, second, other] = [...liveUngroupIntents(doc)];
    const key = (marker: Y.ID, author: number) => marker.client.toString(36) + ':' + marker.clock.toString(36) + '/' + author.toString(36);
    expect(createHistoricalReplayFloorLookup(doc)('shared', Y.createID(91, 100))).toBe(false);
    commitUngroupAcks(doc, [
      { key: key(first.marker, 91), clock: 10 },
      { key: key(second.marker, 91), clock: 4 },
      { key: key(first.marker, 92), clock: 20 },
      { key: key(other.marker, 91), clock: 1 }
    ]);
    const lookup = createHistoricalReplayFloorLookup(doc);
    expect(lookup('shared', Y.createID(91, 3))).toBe(false);
    expect(lookup('shared', Y.createID(91, 4))).toBe(true);
    expect(lookup('shared', Y.createID(91, 9))).toBe(true);
    expect(lookup('shared', Y.createID(92, 19))).toBe(false);
    expect(lookup('shared', Y.createID(92, 20))).toBe(true);
    expect(lookup('shared', Y.createID(93, 100))).toBe(false);
    expect(lookup('other', Y.createID(91, 1))).toBe(true);
    expect(lookup('missing', Y.createID(91, 100))).toBe(false);

    doc.getArray(UNGROUP_INTENTS).delete(1, 1);
    const afterDeletion = createHistoricalReplayFloorLookup(doc);
    expect(afterDeletion('shared', Y.createID(91, 9))).toBe(false);
    expect(afterDeletion('shared', Y.createID(91, 10))).toBe(true);
    const fresh = new Y.Doc();
    try {
      Y.applyUpdate(fresh, Y.encodeStateAsUpdate(doc));
      expect(createHistoricalReplayFloorLookup(fresh)('shared', Y.createID(91, 10))).toBe(true);
      expect(createHistoricalReplayFloorLookup(fresh)('shared', Y.createID(91, 9))).toBe(false);
      expect(Y.encodeStateAsUpdate(fresh)).toEqual(Y.encodeStateAsUpdate(doc));
    } finally {
      fresh.destroy();
    }
  } finally {
    doc.destroy();
  }
});

it('checks long and malformed rosters across the bounded parsing prefix and multiple authors', () => {
  const doc = new Y.Doc();
  doc.clientID = 200;
  try {
    const ids = Array.from({ length: 70 }, (_, i) => Y.createID(50, i * 2 + 10));
    recordUngroupIntent(doc, 'long', 0, [...ids, Y.createID(51, 2)]);
    expect(latestUngroupAcks(doc, [Y.createID(50, 1)], 4)).toEqual([]);
    expect(latestUngroupAcks(doc, [Y.createID(50, 11)], 4)).toEqual([]);
    for (const index of [0, 30, 31, 32, 33, 69]) {
      expect(latestUngroupAcks(doc, [ids[index], ids[index]], 4)).toHaveLength(1);
    }
    expect(latestUngroupAcks(doc, [Y.createID(50, 1), Y.createID(51, 2)], 4)).toHaveLength(1);
    expect(latestUngroupAcks(doc, [Y.createID(51, 3)], 4)).toEqual([]);
    const roster = '1e:a.' + Array.from({ length: 31 }, () => '2').join('.') + '.-1.2;1f:7';
    doc.getArray<string>(UNGROUP_INTENTS).push(['malformed/0/' + roster]);
    expect(latestUngroupAcks(doc, [Y.createID(50, 72)], 4)).toHaveLength(2);
    expect(latestUngroupAcks(doc, [Y.createID(50, 74)], 4)).toHaveLength(1);
    expect(latestUngroupAcks(doc, [Y.createID(51, 7)], 4)).toHaveLength(1);
  } finally {
    doc.destroy();
  }
});

it('preserves explicit root exit when a roster contains the current layer incarnation', () => {
  const doc = new Y.Doc();
  doc.clientID = 50;
  try {
    const layers = doc.getMap<Y.Map<unknown>>('layers');
    const entity = new Y.Map<unknown>();
    layers.set('selected', entity);
    const entries = doc.getMap<string>('members');
    entries.set('l:selected', 'V');
    const id = entity._item?.id;
    const edge = entries._map.get('l:selected');
    if (!id || !edge) throw new Error('Missing test Yjs item');
    recordUngroupIntent(doc, 'root', Y.getState(doc.store, doc.clientID), [
      id,
      ...Array.from({ length: 80 }, (_, i) => Y.createID(id.client, id.clock + i + 1))
    ]);
    expect(needsRootExit(doc, entity, edge)).toBe(true);
    commitUngroupAcks(doc, latestUngroupAcks(doc, [id], 0));
    expect(needsRootExit(doc, entity, edge)).toBe(false);
    // A replacement authored by a different peer has no matching
    // incarnation even when it reuses the same logical ID.
    const fresh = new Y.Doc();
    try {
      fresh.clientID = 51;
      Y.applyUpdate(fresh, Y.encodeStateAsUpdate(doc));
      const other = new Y.Map<unknown>();
      fresh.getMap<Y.Map<unknown>>('layers').set('selected', other);
      expect(needsRootExit(fresh, other, edge)).toBe(false);
    } finally {
      fresh.destroy();
    }
  } finally {
    doc.destroy();
  }
});
