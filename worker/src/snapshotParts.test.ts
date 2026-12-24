import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { splitSnapshotParts } from './snapshotParts';

it('replays exactly as standard updates, including multiple authors and deletions', () => {
  const original = new Y.Doc();
  const peer = new Y.Doc();
  const recovered = new Y.Doc();
  try {
    for (let index = 0; index < 70; index++) original.getMap('rows').set('a-' + index, 'a'.repeat(46));
    for (let index = 0; index < 90; index++) peer.getMap('rows').set('b-' + index, 'b'.repeat(57));
    Y.applyUpdate(original, Y.encodeStateAsUpdate(peer));
    for (let index = 10; index < 60; index += 2) original.getMap('rows').delete('a-' + index);
    for (let index = 14; index < 87; index += 3) original.getMap('rows').delete('b-' + index);
    const snapshot = Y.encodeStateAsUpdate(original);
    const parts = splitSnapshotParts(snapshot, 512);
    expect(parts?.length).toBeGreaterThan(2);
    for (const part of parts ?? []) {
      expect(part.byteLength).toBeLessThanOrEqual(512);
      Y.applyUpdate(recovered, part);
    }
    expect(Y.encodeStateAsUpdate(recovered)).toEqual(snapshot);
    expect(Y.encodeStateVector(recovered)).toEqual(Y.encodeStateVector(original));
  } finally {
    original.destroy();
    peer.destroy();
    recovered.destroy();
  }
});

it('does not rewrite a small snapshot or write an oversized indivisible struct', () => {
  const doc = new Y.Doc();
  try {
    doc.getMap('meta').set('label', 'x');
    expect(splitSnapshotParts(Y.encodeStateAsUpdate(doc), 512)).toBeNull();
    doc.getMap('meta').set('label', 'x'.repeat(1500));
    expect(splitSnapshotParts(Y.encodeStateAsUpdate(doc), 512)).toBeNull();
  } finally {
    doc.destroy();
  }
});
