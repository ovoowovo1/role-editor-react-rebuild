import type { RecoveryChange } from './recoveryChanges';

export interface RecoveryEntry {
  room: string;
  source: string;
  operation: string;
  created: number;
  changes: RecoveryChange[];
}

interface Summary {
  operation: string;
  bytes: number;
}

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 100;

// Only recovery copies are pruned. The sync journal lives in a separate database.
export function nextIndex(previous: Summary[], item: Summary) {
  if (item.bytes > MAX_BYTES) throw new Error('Recovery entry exceeds room quota');
  const index = [item, ...previous.filter(row => row.operation !== item.operation)];
  let total = 0;
  const end = index.findIndex((row, i) => {
    total += row.bytes;
    return i >= MAX_ENTRIES || total > MAX_BYTES;
  });
  return end < 0 ? index : index.slice(0, end);
}

let opening: Promise<IDBDatabase> | undefined;
function database() {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('role-editor-local-recovery', 1);
      let expired = false;
      const timeout = setTimeout(() => {
        expired = true;
        reject(new Error('Local history database did not open'));
      }, 5000);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('rooms');
        request.result.createObjectStore('entries', { keyPath: ['room', 'operation'] });
      };
      request.onerror = () => {
        clearTimeout(timeout);
        reject(request.error);
      };
      request.onsuccess = () => {
        clearTimeout(timeout);
        const db = request.result;
        if (expired) return db.close();
        db.onversionchange = db.onclose = () => {
          db.close();
          opening = undefined;
        };
        resolve(db);
      };
    }).catch(error => {
      opening = undefined;
      throw error;
    });
  }
  return opening;
}

export async function saveRecovery(entry: RecoveryEntry) {
  const db = await database();
  const item = { operation: entry.operation, bytes: new TextEncoder().encode(JSON.stringify(entry)).length };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['rooms', 'entries'], 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Recovery write aborted'));
    const rooms = tx.objectStore('rooms');
    const entries = tx.objectStore('entries');
    const read = rooms.get(entry.room);
    read.onsuccess = () => {
      try {
        const previous: Summary[] = read.result ?? [];
        const index = nextIndex(previous, item);
        const keep = new Set(index.map(row => row.operation));
        for (const row of previous) {
          if (!keep.has(row.operation)) entries.delete([entry.room, row.operation]);
        }
        entries.put(entry);
        rooms.put(index, entry.room);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  });
}

export async function readRecovery(room: string): Promise<RecoveryEntry[]> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['rooms', 'entries']);
    const rows: RecoveryEntry[] = [];
    tx.oncomplete = () => resolve(rows);
    tx.onabort = () => reject(tx.error);
    const index = tx.objectStore('rooms').get(room);
    index.onsuccess = () => {
      for (const { operation } of index.result ?? []) {
        const read = tx.objectStore('entries').get([room, operation]);
        read.onsuccess = () => { if (read.result) rows.push(read.result); };
      }
    };
  });
}
