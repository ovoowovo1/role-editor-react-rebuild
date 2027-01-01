import { performance } from 'node:perf_hooks';
import * as Y from 'yjs';
import { makeEditorSmokeRole } from '../e2e/editorSmoke.helpers.ts';
import { getRoleYRoots, replaceYDocFromRole } from '../src/lib/collab/roleYjsSchema.ts';

function median(samples) {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
}

const results = [];
for (const layers of [600, 3000]) {
  const role = makeEditorSmokeRole(1);
  role.decorations = Array.from({ length: layers }, (_, i) => ({
    ...role.decorations[0],
    id: 'bench-layer-' + i,
    x: i % 31
  }));
  const doc = new Y.Doc();
  replaceYDocFromRole(doc, role);
  const base = Y.encodeStateAsUpdate(doc);
  const changed = getRoleYRoots(doc).decorations.get('bench-layer-0');
  const deltas = [];
  const snapshots = [];
  const encodeMs = [];
  doc.on('update', update => deltas.push(update));
  for (let i = 1; i <= 65; i++) {
    changed.set('x', i);
    const start = performance.now();
    snapshots.push(Y.encodeStateAsUpdate(doc).length);
    encodeMs.push(performance.now() - start);
  }
  const compacted = new Y.Doc();
  const start = performance.now();
  const merged = Y.mergeUpdates([base, ...deltas]);
  Y.applyUpdate(compacted, merged);
  const snapshot = Y.encodeStateAsUpdate(compacted);
  const compactMs = performance.now() - start;
  if (getRoleYRoots(compacted).decorations.get('bench-layer-0').get('x') !== 65) {
    throw new Error('Incorrect cache recovery');
  }
  results.push({
    layers,
    edits: deltas.length,
    snapshotBytes: median(snapshots),
    ordinarySnapshotEncodeMs: median(encodeMs),
    journalBytes: median(deltas.map(update => update.length)),
    compactedBytes: snapshot.length,
    compactMs
  });
  compacted.destroy();
  doc.destroy();
}
console.log(JSON.stringify(results, null, 2));
