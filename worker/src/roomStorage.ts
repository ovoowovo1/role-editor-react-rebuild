import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { equalBytes } from '../../src/lib/collab/byteEquality';
import { encodePendingStoreUpdate } from '../../src/lib/collab/yjsInternals';
import { fullSyncReplyCache } from './fullSyncReplyCache';
import { SNAPSHOT_PART_BYTES, splitSnapshotParts } from './snapshotParts';

const COMPACT_UPDATE_THRESHOLD = 100;
const OVERSIZED_SNAPSHOT_RETRY_MS = 15_000;
const LARGE_SNAPSHOT_BYTES = 256 * 1024;
const IDLE_REPLAY_BYTES = 32 * 1024;
const IDLE_REPLAY_UPDATES = 48;
export const MAX_ROOM_STORAGE_BYTES = 16 * 1024 * 1024;

export class RoomStorageQuotaError extends Error {
  constructor(message = 'Room storage quota exceeded') {
    super(message);
    this.name = 'RoomStorageQuotaError';
  }
}

type SnapshotRow = {
  state: ArrayBuffer;
};

type UpdateRow = {
  payload: ArrayBuffer;
};

type JournalRow = UpdateRow & { seq: number };

export function asUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function isOversizedSqliteWrite(error: unknown): boolean {
  return error instanceof Error && error.message.endsWith(': SQLITE_TOOBIG');
}

export function initRoomTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS room_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_salt TEXT,
      password_hash TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS y_snapshots (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      state BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS y_updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      payload BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS y_pending (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS room_tokens (
      token_hash TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'editor',
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS auth_failures (
      key TEXT PRIMARY KEY,
      fail_count INTEGER NOT NULL,
      locked_until INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

export class CollabRoomStorage {
  private doc: Y.Doc | null = null;
  private pendingUpdateCount = 0;
  private pendingUpdateBytes = 0;
  private snapshotBytes = 0;
  private _durablePending: Uint8Array | null = null;
  private pendingStoredInRow = false;
  private compactionScheduled = false;
  private compactionRetryAfter = -Infinity;
  private retrySplitOnClose = false;

  constructor(private readonly ctx: DurableObjectState) {}

  get loadedDoc(): Y.Doc | null {
    return this.doc;
  }

  get durablePending(): Uint8Array | null {
    return this._durablePending;
  }

  get totalTrackedBytes(): number {
    return this.snapshotBytes + this.pendingUpdateBytes + (this.pendingStoredInRow ? (this._durablePending?.byteLength ?? 0) : 0);
  }

  assertStorageQuota(incomingBytes: number): void {
    if (this.totalTrackedBytes + incomingBytes > MAX_ROOM_STORAGE_BYTES) {
      throw new RoomStorageQuotaError();
    }
  }

  ensureDocLoaded(): Y.Doc {
    if (this.doc) return this.doc;
    const doc = new Y.Doc();
    const snapshotRows = this.ctx.storage.sql.exec<SnapshotRow>('SELECT state FROM y_snapshots WHERE id = 1').toArray();
    const snapshot = snapshotRows[0]?.state;
    this.snapshotBytes = snapshot?.byteLength ?? 0;
    if (snapshot) Y.applyUpdate(doc, asUint8Array(snapshot), 'storage');
    const updateRows = this.ctx.storage.sql.exec<JournalRow>('SELECT seq, payload FROM y_updates ORDER BY seq ASC').toArray();
    this.pendingUpdateBytes = 0;
    this.pendingUpdateCount = 0;
    for (const row of updateRows) {
      if (!row.payload) continue;
      if (row.seq < 0) {
        this.snapshotBytes += row.payload.byteLength;
      } else {
        this.pendingUpdateBytes += row.payload.byteLength;
        this.pendingUpdateCount += 1;
      }
      Y.applyUpdate(doc, asUint8Array(row.payload), 'storage');
    }
    const pending = this.ctx.storage.sql.exec<UpdateRow>('SELECT payload FROM y_pending WHERE id = 1').toArray()[0];
    if (pending) Y.applyUpdateV2(doc, asUint8Array(pending.payload), 'storage');
    this._durablePending = encodePendingStoreUpdate(doc.store);
    this.pendingStoredInRow = Boolean(pending);
    this.doc = doc;
    return doc;
  }

  discardLoadedDoc(doc?: Y.Doc | null): void {
    const target = doc ?? this.doc;
    if (this.doc === target) this.doc = null;
    target?.destroy();
  }

  persistSyncUpdates(doc: Y.Doc, applied: Uint8Array[], pending: Uint8Array | null, payload: Uint8Array): void {
    const incomingBytes =
      applied.reduce((sum, u) => sum + u.byteLength, 0) + (pending ? Math.max(0, pending.byteLength - (this._durablePending?.byteLength ?? 0)) : 0);
    if (incomingBytes > 0) {
      this.assertStorageQuota(incomingBytes);
    }
    const pendingChanged = !equalBytes(pending, this._durablePending);
    const append = () => {
      for (const update of applied) this.persistUpdate(update);
      if (!pendingChanged) return;
      if (pending) {
        this.ctx.storage.sql.exec('INSERT INTO y_pending (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload', pending);
      } else {
        this.ctx.storage.sql.exec('DELETE FROM y_pending WHERE id = 1');
      }
    };
    const previousCount = this.pendingUpdateCount;
    const previousBytes = this.pendingUpdateBytes;
    try {
      if (pendingChanged || applied.length > 1) this.ctx.storage.transactionSync(append);
      else append();
    } catch (error) {
      // Failed SQL rolled back the applied rows, not the in-memory counters.
      this.pendingUpdateCount = previousCount;
      this.pendingUpdateBytes = previousBytes;
      // A large import may exceed one SQLite row even when it is entirely
      // pending on missing dependencies. Both kinds of state can be kept
      // in a verified, atomically installed split V1 snapshot.
      const oversized = (pending?.byteLength ?? 0) > SNAPSHOT_PART_BYTES || applied.some(update => update.byteLength > SNAPSHOT_PART_BYTES);
      if (!isOversizedSqliteWrite(error) || !oversized) throw error;
      // The preceding unresolved state is already durable. The original
      // V1 increment replays both applied and pending changes; avoid
      // rewriting the oversized checkpoint or duplicating the applied rows.
      // Bound this journal tail using the existing idle replay limits.
      if (
        pendingChanged &&
        pending &&
        this._durablePending &&
        this.pendingUpdateCount < IDLE_REPLAY_UPDATES &&
        this.pendingUpdateBytes + payload.byteLength <= IDLE_REPLAY_BYTES
      ) {
        const decoder = decoding.createDecoder(payload);
        const type = decoding.readVarUint(decoder);
        if (type === syncProtocol.messageYjsUpdate || type === syncProtocol.messageYjsSyncStep2) {
          this.persistUpdate(decoding.readVarUint8Array(decoder));
          this._durablePending = pending;
          return;
        }
      }
      this.commitWithSnapshot(Y.encodeStateAsUpdate(doc), Date.now(), write => write());
      this.pendingStoredInRow = false;
      this._durablePending = pending;
      return;
    }
    if (pendingChanged) this.pendingStoredInRow = Boolean(pending);
    this._durablePending = pending;
  }

  scheduleCompaction(): void {
    if (this.pendingUpdateCount < COMPACT_UPDATE_THRESHOLD || this.compactionScheduled || Date.now() < this.compactionRetryAfter) return;
    this.compactionScheduled = true;
    this.ctx.waitUntil(
      new Promise<void>(resolve => {
        setTimeout(() => {
          this.compactionScheduled = false;
          try {
            if (this.pendingUpdateCount >= COMPACT_UPDATE_THRESHOLD) this.compactPersistedRoom();
          } catch (error) {
            console.error('Collaboration snapshot compaction failed', error);
          } finally {
            resolve();
          }
        }, 0);
      })
    );
  }

  commitWithSnapshot<T>(snapshot: Uint8Array | null, now: number, operation: (write: () => void) => T, allowSplit = true): T {
    const commit = (first: Uint8Array | null, tail?: readonly Uint8Array[]) =>
      this.ctx.storage.transactionSync(() =>
        operation(() => {
          if (first) this.writeSnapshot(first, now, tail);
        })
      );

    let result: T;
    try {
      result = commit(snapshot);
    } catch (error) {
      if (!snapshot || !isOversizedSqliteWrite(error)) throw error;
      if (!allowSplit) {
        // Re-encoding and verifying the parts can take hundreds of ms.
        // Defer that cost to the last disconnect, away from live editing.
        this.retrySplitOnClose = snapshot.byteLength > SNAPSHOT_PART_BYTES;
        throw error;
      }
      const parts = splitSnapshotParts(snapshot);
      if (!parts) throw error;
      const [first, ...tail] = parts;
      result = commit(first, tail);
    }
    if (snapshot) this.markSnapshotPersisted(snapshot.byteLength);
    return result;
  }

  maybeCompactOnIdle(): void {
    if (this.doc) fullSyncReplyCache.invalidate(this.doc);
    let pendingCount: number;
    let pendingBytes: number;
    let hasPending: boolean;
    let snapshotBytes: number;

    if (!this.doc) {
      const journal = this.ctx.storage.sql
        .exec<{ count: number; bytes: number }>('SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(payload)), 0) AS bytes FROM y_updates WHERE seq > 0')
        .one();
      if (journal.count === 0) return;
      pendingCount = journal.count;
      pendingBytes = journal.bytes;
      hasPending = this.ctx.storage.sql.exec('SELECT 1 FROM y_pending WHERE id = 1').toArray().length > 0;
      if (!hasPending && pendingCount <= IDLE_REPLAY_UPDATES && pendingBytes <= IDLE_REPLAY_BYTES) {
        snapshotBytes = this.ctx.storage.sql
          .exec<{ bytes: number }>(
            'SELECT COALESCE((SELECT LENGTH(state) FROM y_snapshots WHERE id = 1), 0) + COALESCE((SELECT SUM(LENGTH(payload)) FROM y_updates WHERE seq < 0), 0) AS bytes'
          )
          .one().bytes;
      } else {
        snapshotBytes = 0;
      }
    } else {
      if (this.pendingUpdateCount === 0) return;
      pendingCount = this.pendingUpdateCount;
      pendingBytes = this.pendingUpdateBytes;
      hasPending = Boolean(this._durablePending);
      snapshotBytes = this.snapshotBytes;
    }

    // The journal is already durable. Replay a bounded small tail rather
    // than rewriting a large snapshot just because everyone left.
    if (this.canSkipIdleCompaction(hasPending, pendingCount, pendingBytes, snapshotBytes)) return;
    this.compactPersistedRoom(true);
  }

  private appendUpdateRow(update: Uint8Array, now: number, seq: number | null = null): void {
    this.ctx.storage.sql.exec('INSERT INTO y_updates (payload, created_at, seq) VALUES (?, ?, ?)', update, now, seq);
  }

  private persistUpdate(update: Uint8Array): void {
    this.appendUpdateRow(update, Date.now());
    this.pendingUpdateCount += 1;
    this.pendingUpdateBytes += update.byteLength;
  }

  private compactPersistedRoom(idle = false): void {
    if (Date.now() < this.compactionRetryAfter && !(idle && this.retrySplitOnClose)) return;
    this.retrySplitOnClose = false;
    try {
      const merged = Y.encodeStateAsUpdate(this.ensureDocLoaded());
      this.commitWithSnapshot(merged, Date.now(), write => write(), idle);
    } catch (error) {
      if (!isOversizedSqliteWrite(error)) throw error;
      // The failed transaction leaves the journal intact. Give edits (such as Undo)
      // time to shrink the document before trying again on a later edit or close.
      this.compactionRetryAfter = Date.now() + OVERSIZED_SNAPSHOT_RETRY_MS;
      console.error('Collaboration snapshot compaction failed', error);
    }
  }

  private writeSnapshot(merged: Uint8Array, now: number, tail: readonly Uint8Array[] = []): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO y_snapshots (id, state, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at',
      merged,
      now
    );
    this.ctx.storage.sql.exec('DELETE FROM y_updates');
    // Negative sequence IDs sort before ordinary positive journal rows. Old
    // readers already replay them in sequence; new readers count only edits.
    tail.forEach((part, index) => {
      this.appendUpdateRow(part, now, index - tail.length);
    });
    // The snapshot already includes unresolved structs and deletions.
    this.ctx.storage.sql.exec('DELETE FROM y_pending WHERE id = 1');
    this.pendingStoredInRow = false;
    this.ctx.storage.sql.exec('UPDATE room_meta SET updated_at = ? WHERE id = 1', now);
  }

  private markSnapshotPersisted(bytes: number): void {
    this.pendingUpdateCount = 0;
    this.pendingUpdateBytes = 0;
    this.snapshotBytes = bytes;
    this.compactionRetryAfter = -Infinity;
    this.retrySplitOnClose = false;
  }

  private canSkipIdleCompaction(hasPending: boolean, pendingCount: number, pendingBytes: number, snapshotBytes: number): boolean {
    return !hasPending && snapshotBytes >= LARGE_SNAPSHOT_BYTES && pendingCount <= IDLE_REPLAY_UPDATES && pendingBytes <= IDLE_REPLAY_BYTES;
  }
}
