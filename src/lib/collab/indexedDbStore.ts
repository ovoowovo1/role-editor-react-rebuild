import * as Y from 'yjs';
import { equalBytes } from './byteEquality';

const DB_NAME = 'tw-role-editor-collab-v1';
const STORE_NAME = 'rooms';
const ROOM_CACHE_OPEN_TIMEOUT_MS = 8_000;
const cacheReadError = () => new Error('Cannot read local room cache');
export const COLLAB_CACHE_COMPACT_COUNT = 65;
const COLLAB_CACHE_LARGE_BATCH_COUNT = 8;
const COLLAB_CACHE_LARGE_BATCH_BYTES = 128 * 1024;

// Several debounced journals can hold megabytes long before reaching 65
// entries. Keep the normal cadence for small edits and compact heavy batches
// sooner, without reading each record just to count bytes on every write.
export function collabCacheCompactCount(appendedBytes: number): number {
  return appendedBytes >= COLLAB_CACHE_LARGE_BATCH_BYTES
    ? COLLAB_CACHE_LARGE_BATCH_COUNT : COLLAB_CACHE_COMPACT_COUNT;
}

function openCollabDb(requireCacheRead: boolean): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let expired = false;
    const settle = (db: IDBDatabase | null) => {
      // An available API that fails to open may conceal durable offline edits.
      if (!db && requireCacheRead) reject(cacheReadError());
      else resolve(db);
    };
    // A stalled open must release a pending save so the idle retry can run.
    // No transaction has started yet, so a late handle can be closed safely.
    const timeout = setTimeout(() => {
      expired = true;
      settle(null);
    }, ROOM_CACHE_OPEN_TIMEOUT_MS);
    const finish = (db: IDBDatabase | null) => {
      clearTimeout(timeout);
      if (expired) db?.close();
      else settle(db);
    };
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (expired) request.transaction?.abort();
        else request.result.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

// Keep the original snapshot key and use disjoint compound keys for deltas.
// Read, compact and remove a room's journal in the same IDB transaction.
function journal(roomId: string) {
  return IDBKeyRange.bound([roomId], [roomId, []], true, true);
}

function bytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

async function accessRoom<T>(
  mode: IDBTransactionMode,
  fallback: T,
  run: (store: IDBObjectStore, setResult: (value: T) => void) => void,
  unavailable = fallback,
  requireCacheRead = false
): Promise<T> {
  const db = await openCollabDb(requireCacheRead);
  if (!db) return unavailable;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, mode);
      let result = fallback;
      const finish = (value: T) => { db.close(); resolve(value); };
      tx.oncomplete = () => finish(result);
      tx.onabort = () => finish(fallback);
      try {
        run(tx.objectStore(STORE_NAME), value => { result = value; });
      } catch {
        tx.abort();
      }
    } catch {
      db.close();
      resolve(fallback);
    }
  });
}

function readUpdates(store: IDBObjectStore, roomId: string, receive: (base: Uint8Array | null, entries: Uint8Array[]) => void) {
  const snapshot = store.get(roomId);
  const updates = store.getAll(journal(roomId));
  updates.onsuccess = () => {
    const entries = (updates.result as unknown[]).map(bytes).filter((entry): entry is Uint8Array => !!entry);
    receive(bytes(snapshot.result), entries);
  };
}

export async function loadCollabRoomState(
  roomId: string,
  merge: (updates: Uint8Array[]) => Uint8Array | Promise<Uint8Array> = Y.mergeUpdates
): Promise<Uint8Array | null> {
  const updates = await accessRoom<Uint8Array[] | null>('readonly', null, (store, setResult) => {
    readUpdates(store, roomId, (base, entries) => setResult(base ? [base, ...entries] : entries));
  }, [], true);
  // A database that opened but aborted the read might contain offline edits.
  if (!updates) throw cacheReadError();
  if (updates.length < 2) return updates[0] ?? null;
  // Only an absent cache is empty. A failed merge may contain unsynced edits.
  return merge(updates);
}

export function saveCollabRoomState(roomId: string, state: Uint8Array): Promise<boolean> {
  return accessRoom('readwrite', false, (store, setResult) => {
    store.put(state, roomId);
    store.delete(journal(roomId));
    setResult(true);
  });
}

export function appendCollabRoomUpdate(roomId: string, update: Uint8Array): Promise<number> {
  return accessRoom('readwrite', 0, (store, setResult) => {
    const count = store.count(journal(roomId));
    count.onsuccess = () => {
      store.add(update, [roomId, crypto.randomUUID()]);
      setResult(count.result + 1);
    };
  });
}


// Executed in a worker. Compute outside the shared object-store lock.
// Journal records are immutable after append; a reset or another compaction
// removes their keys, while newly appended keys are safe to leave untouched.
export async function compactCollabRoomUpdates(roomId: string, minimum = COLLAB_CACHE_COMPACT_COUNT): Promise<boolean> {
  const range = journal(roomId);
  type CaptureResult =
    | { status: 'failed' }
    | { status: 'skip' }
    | { status: 'ready'; base: Uint8Array | null; entries: Uint8Array[]; keys: IDBValidKey[] };
  const capture = await accessRoom<CaptureResult>(
    'readonly',
    { status: 'failed' },
    (store, setResult) => {
      const keys = store.getAllKeys(range);
      keys.onsuccess = () => {
        if (!keys.result.length || keys.result.length < minimum) {
          setResult({ status: 'skip' });
          return;
        }
        readUpdates(store, roomId, (base, entries) => {
          // Avoid deleting an unrecognized record that wasn't in the merge.
          if (keys.result.length === entries.length) {
            setResult({ status: 'ready', base, entries, keys: keys.result });
          } else {
            setResult({ status: 'skip' });
          }
        });
      };
    },
    { status: 'skip' }
  );
  if (capture.status === 'failed') return false;
  if (capture.status === 'skip') return true;
  const doc = new Y.Doc();
  let next: Uint8Array;
  try {
    doc.transact(() => {
      if (capture.base) Y.applyUpdate(doc, capture.base);
      for (const entry of capture.entries) Y.applyUpdate(doc, entry);
    });
    next = Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }

  return accessRoom<boolean>('readwrite', false, (store, setResult) => {
    const currentBase = store.get(roomId);
    const keys = store.getAllKeys(range);
    keys.onsuccess = () => {
      if (!equalBytes(capture.base, bytes(currentBase.result))) {
        setResult(true);
        return;
      }
      let matched = 0;
      for (const key of keys.result) {
        if (indexedDB.cmp(key, capture.keys[matched]) === 0) matched++;
        if (matched === capture.keys.length) break;
      }
      if (matched !== capture.keys.length) {
        setResult(true);
        return;
      }
      store.put(next, roomId);
      if (matched === keys.result.length) store.delete(range);
      else for (const key of capture.keys) store.delete(key);
      setResult(true);
    };
  });
}

export function deleteCollabRoomState(roomId: string): Promise<void> {
  return accessRoom<void>('readwrite', undefined, store => {
    store.delete(roomId);
    store.delete(journal(roomId));
  });
}
