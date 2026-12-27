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
  created?: number;
}

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 100;

// Only recovery copies are pruned. The sync journal lives in a separate database.
export function nextIndex(previous: Summary[], item: Summary) {
  if (item.bytes > MAX_BYTES) throw new Error('Recovery entry exceeds room quota');
  const index = [item, ...previous.filter(row => row.operation !== item.operation)];
  // A delayed retry must not displace a newer edit. Legacy rows retain their order.
  index.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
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
        if (expired) {
          request.transaction?.abort();
          return;
        }
        request.result.createObjectStore('rooms');
        request.result.createObjectStore('entries', { keyPath: ['room', 'operation'] });
      };
      request.onerror = () => {
        clearTimeout(timeout);
        reject(request.error ?? new Error('Local history database failed to open'));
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

function isInvalidStateError(error: unknown): boolean {
  return error instanceof Error && error.name === 'InvalidStateError';
}

async function withRecoveryTransaction<T>(
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction) => Promise<T>
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const db = await database();
    try {
      const tx = db.transaction(['rooms', 'entries'], mode);
      return await run(tx);
    } catch (error) {
      if (attempt === 0 && isInvalidStateError(error)) {
        opening = undefined;
        continue;
      }
      throw error;
    }
  }
  throw new Error('Local history database unavailable');
}

export async function saveRecovery(entry: RecoveryEntry, onFailure?: () => void) {
  const item = { operation: entry.operation, created: entry.created, bytes: new TextEncoder().encode(JSON.stringify(entry)).length };
  if (item.bytes > MAX_BYTES) throw new Error('Recovery entry exceeds room quota');
  try {
    await writeEntry(entry, item);
  } catch {
    onFailure?.();
    scheduleRetry(entry, item, 0);
  }
}

const retryDelays = [500, 2_000, 8_000];
interface Pending extends Summary {
  timer: ReturnType<typeof setTimeout>;
}
const pending = new Map<string, Pending[]>();

// Retain only failed recovery copies, never a session, Y.Doc or UI callback.
function scheduleRetry(entry: RecoveryEntry, item: Summary, attempt: number) {
  if (attempt >= retryDelays.length) return;
  const { room } = entry;
  const rows = pending.get(room) ?? [];
  const keep = new Set(nextIndex(rows, item));
  for (const row of rows) if (!keep.has(row)) clearTimeout(row.timer);
  if (!keep.has(item)) return;
  const timer = setTimeout(() => {
    const remaining = pending.get(room)?.filter(row => row.timer !== timer) ?? [];
    if (remaining.length) pending.set(room, remaining);
    else pending.delete(room);
    void writeEntry(entry, item).catch(() => scheduleRetry(entry, item, attempt + 1));
  }, retryDelays[attempt]);
  pending.set(room, [{ ...item, timer }, ...rows.filter(row => keep.has(row))]);
}

async function writeEntry(entry: RecoveryEntry, item: Summary) {
  await withRecoveryTransaction('readwrite', (tx) => new Promise<void>((resolve, reject) => {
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
        if (keep.has(entry.operation)) entries.put(entry);
        rooms.put(index, entry.room);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  }));
}

export async function readRecovery(room: string): Promise<RecoveryEntry[]> {
  return withRecoveryTransaction('readonly', (tx) => new Promise((resolve, reject) => {
    const rows: RecoveryEntry[] = [];
    tx.oncomplete = () => resolve(rows);
    tx.onabort = () => reject(tx.error ?? new Error('Recovery read aborted'));
    const index = tx.objectStore('rooms').get(room);
    index.onsuccess = () => {
      for (const { operation } of index.result ?? []) {
        const read = tx.objectStore('entries').get([room, operation]);
        read.onsuccess = () => { if (read.result) rows.push(read.result); };
      }
    };
  }));
}
