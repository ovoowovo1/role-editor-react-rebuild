// Run with node --expose-gc --import tsx scripts/benchCrdt.mjs
import * as Y from 'yjs';
import { makeRoleDocument, makeDecorationLayer } from '../src/test/roleFixtures.ts';
import { applyTranslateDelta } from '../src/lib/editor/editorTransformUtils.ts';
import { applyRoleDiffToYDoc, createRoleProjection, getRoleYRoots, LOCAL_YJS_ORIGIN, replaceYDocFromRole } from '../src/lib/collab/roleYjsSchema.ts';

function summary(samples) {
  samples.sort((a, b) => a - b);
  const at = p => Number(samples[Math.ceil(samples.length * p) - 1].toFixed(4));
  return { medianMs: at(0.5), p95Ms: at(0.95), samples: samples.length };
}

function run(layers) {
  const doc = new Y.Doc();
  replaceYDocFromRole(
    doc,
    makeRoleDocument({
      decorations: Array.from({ length: layers }, (_, i) => makeDecorationLayer('d' + i))
    })
  );
  const roots = getRoleYRoots(doc);
  const undo = new Y.UndoManager([roots.meta, roots.groups, roots.decorations], {
    trackedOrigins: new Set([LOCAL_YJS_ORIGIN])
  });
  const read = createRoleProjection(doc);
  let role = read();
  function snapshot() {
    const bytes = Y.encodeStateAsUpdate(doc).length;
    let maxOrderKey = 0;
    roots.decorations.forEach(entry => {
      maxOrderKey = Math.max(maxOrderKey, entry.get('orderKey').length);
    });
    global.gc?.();
    return { bytes, maxOrderKey, undoDepth: undo.undoStack.length, heapBytes: process.memoryUsage().heapUsed };
  }
  const initial = snapshot();
  const times = { rename: [], move: [], renameProjection: [], insert: [], remove: [] };
  // Each block contains 49 renames, 49 single-layer moves and an insert/delete
  // pair. Insert into the same gap, retiring the previous tail each time.
  for (let i = 0; i < 10_000; i++) {
    const op = i % 100 === 98 ? 'insert' : i % 100 === 99 ? 'remove' : i % 2 ? 'move' : 'rename';
    let next;
    if (op === 'insert') {
      const layer = makeDecorationLayer('extra' + i);
      const decorations = role.decorations.slice();
      const layerOrder = role.layerOrder.slice();
      decorations.splice(1, 0, layer);
      layerOrder.splice(layerOrder.indexOf('d0') + 1, 0, layer.id);
      next = { ...role, decorations, layerOrder };
    } else if (op === 'remove') {
      next = { ...role, decorations: role.decorations.slice(0, -1), layerOrder: role.layerOrder.slice(0, -1) };
    } else {
      next = op === 'move' ? applyTranslateDelta(role, ['d0'], 1, 0) : { ...role, name: String(i) };
    }
    const start = performance.now();
    if (!applyRoleDiffToYDoc(doc, role, next)) throw new Error('Missing edit ' + i);
    const applied = performance.now();
    role = read();
    const end = performance.now();
    undo.stopCapturing();
    if (i >= 100) {
      times[op].push(applied - start);
      if (op === 'rename') times.renameProjection.push(end - applied);
    }
  }
  if (role.decorations.length !== layers || role.decorations[0].x !== 4900) throw new Error('Unexpected final role');
  const final = snapshot();
  undo.clear();
  const cleared = snapshot();
  console.log(
    JSON.stringify({
      layers,
      initial,
      final,
      cleared,
      timings: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, summary(v)]))
    })
  );
  undo.destroy();
  doc.destroy();
}

for (const layers of [1000, 5000, 10000]) run(layers);
