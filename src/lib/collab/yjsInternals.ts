import * as Y from 'yjs';

/**
 * Dedicated boundary isolating direct access to Yjs internal properties
 * (`_map`, `_item`, `_start`, `_transaction`, `_transactionCleanups`,
 * `store.pendingStructs`, `store.pendingDs`).
 *
 * Centralizing these accesses makes Yjs version upgrades auditable in one file.
 */

export function yMapRaw<T>(map: Y.Map<T>): Map<string, Y.Item> {
  return map._map;
}

export function yMapItem<T>(map: Y.Map<T>, key: string): Y.Item | undefined {
  return map._map.get(key);
}

export function yTypeItem(type: { _item: Y.Item | null }): Y.Item | null {
  return type._item;
}

export function yArrayStart<T>(array: Y.Array<T>): Y.Item | null {
  return array._start;
}

export function hasActiveYjsTransaction(doc: Y.Doc): boolean {
  return doc._transaction !== null;
}

export function getYjsTransactionCleanups(doc: Y.Doc): readonly Y.Transaction[] {
  return doc._transactionCleanups;
}

export function getPendingStructsUpdate(store: Y.Doc['store']): Uint8Array | undefined {
  return store.pendingStructs?.update;
}

export function getPendingDeleteSet(store: Y.Doc['store']): Uint8Array | null {
  return store.pendingDs;
}

export function hasPendingStoreState(doc: Y.Doc): boolean {
  return Boolean(doc.store.pendingStructs || doc.store.pendingDs);
}

export function encodePendingStoreUpdate(store: Y.Doc['store']): Uint8Array | null {
  const structs = store.pendingStructs?.update;
  const deletions = store.pendingDs;
  return structs && deletions ? Y.mergeUpdatesV2([structs, deletions]) : (structs ?? deletions);
}
