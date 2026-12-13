import * as Y from 'yjs';

const DB_NAME = 'tw-role-editor-collab-v1';
const STORE_NAME = 'rooms';
export const COLLAB_CACHE_COMPACT_COUNT = 65;

function openCollabDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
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
  run: (store: IDBObjectStore, setResult: (value: T) => void) => void
): Promise<T> {
  const db = await openCollabDb();
  if (!db) return fallback;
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

function readUpdates(store: IDBObjectStore, roomId: string, receive: (updates: Uint8Array[]) => void) {
  const snapshot = store.get(roomId);
  const updates = store.getAll(journal(roomId));
  updates.onsuccess = () => {
    const base = bytes(snapshot.result);
    const entries = (updates.result as unknown[]).map(bytes).filter((entry): entry is Uint8Array => !!entry);
    receive(base ? [base, ...entries] : entries);
  };
}

export async function loadCollabRoomState(
  roomId: string,
  merge: (updates: Uint8Array[]) => Uint8Array | Promise<Uint8Array> = Y.mergeUpdates
): Promise<Uint8Array | null> {
  const updates = await accessRoom<Uint8Array[]>('readonly', [], (store, setResult) => {
    readUpdates(store, roomId, setResult);
  });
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

// Executed in a worker. The readwrite transaction keeps the snapshot and
// journal consistent across tabs even while another tab appends updates.
export function compactCollabRoomUpdates(roomId: string): Promise<void> {
  return accessRoom<void>('readwrite', undefined, store => {
    const count = store.count(journal(roomId));
    count.onsuccess = () => {
      if (count.result < COLLAB_CACHE_COMPACT_COUNT) return;
      readUpdates(store, roomId, updates => {
        const doc = new Y.Doc();
        try {
          Y.applyUpdate(doc, Y.mergeUpdates(updates));
          store.put(Y.encodeStateAsUpdate(doc), roomId);
          store.delete(journal(roomId));
        } finally {
          doc.destroy();
        }
      });
    };
  });
}

export function deleteCollabRoomState(roomId: string): Promise<void> {
  return accessRoom<void>('readwrite', undefined, store => {
    store.delete(roomId);
    store.delete(journal(roomId));
  });
}
