import * as Y from 'yjs';
import { hasPlacementSlot, placements, type Placement } from './rolePlacementSlots';
import { getYjsTransactionCleanups, yTypeItem } from './yjsInternals';

type EntityRoot = Y.Map<Y.Map<unknown>>;
type Active = Map<string, Placement[]>;
type DocumentIndex = {
  roots: WeakMap<object, Active>;
  processed: WeakSet<Y.Transaction>;
};
const indexes = new WeakMap<Y.Doc, DocumentIndex>();

function updateActive(root: { get(id: string): unknown }, entries: Active, id: string) {
  const entity = root.get(id);
  const slots = entity instanceof Y.Map ? placements(entity) : undefined;
  if (slots?.length) entries.set(id, slots);
  else entries.delete(id);
}

function scanRoot(root: EntityRoot) {
  const entries: Active = new Map();
  for (const id of root.keys()) updateActive(root, entries, id);
  return entries;
}

function observeDocument(doc: Y.Doc): DocumentIndex {
  const existing = indexes.get(doc);
  if (existing) return existing;
  const index: DocumentIndex = { roots: new WeakMap(), processed: new WeakSet() };
  indexes.set(doc, index);
  // A single listener per document; imported and replaced roots are weakly held.
  doc.on('beforeObserverCalls', transaction => {
    for (const [type, keys] of transaction.changed) {
      if (!(type instanceof Y.Map)) continue;
      const entries = index.roots.get(type);
      if (entries) {
        for (const key of keys) if (key !== null) updateActive(type, entries, key);
      } else if (hasPlacementSlot(keys)) {
        const item = yTypeItem(type);
        if (!(item?.parent instanceof Y.Map) || item.parentSub === null) continue;
        const cached = index.roots.get(item.parent);
        // Inspect the current map even if this was an outgoing incarnation.
        if (cached) updateActive(item.parent, cached, item.parentSub);
      }
    }
    index.processed.add(transaction);
  });
  return index;
}

export function indexedPlacements(root: EntityRoot): ReadonlyMap<string, readonly Placement[]> {
  const doc = root.doc;
  if (!doc) return scanRoot(root);
  const index = observeDocument(doc);
  // Synchronous reads inside an active editor transaction or an earlier
  // observer must see in-flight edits, not a stale cached projection. In that
  // exceptional case read directly; the regular observer updates the cache.
  for (const txn of getYjsTransactionCleanups(doc)) {
    if (index.processed.has(txn)) continue;
    for (const [type, keys] of txn.changed) {
      if (Object.is(type, root) ||
          (hasPlacementSlot(keys) && Object.is(yTypeItem(type)?.parent, root))) return scanRoot(root);
    }
  }
  const cached = index.roots.get(root);
  if (cached) return cached;
  const read = scanRoot(root);
  index.roots.set(root, read);
  return read;
}
