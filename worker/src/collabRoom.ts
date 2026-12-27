import { equalBytes } from '../../src/lib/collab/byteEquality';
import { isCompactTransformFlags, LIVE_MOTION_LIMIT } from '../../src/lib/collab/compactTransformProtocol';
import { compactRelay } from '../../src/lib/collab/compactTransformRelay';
import {
  COMPACT_PLACEMENT_PROTOCOL, PLACEMENT_UPGRADE_MESSAGE, supportsPlacementRoom
} from '../../src/lib/collab/placementRoomProtocol';
import { isQueueableMotion, QUEUED_LIVE } from '../../src/lib/collab/liveBatch';
import { createLiveMotionRelay } from './liveMotionRelay';
import { SNAPSHOT_PART_BYTES, splitSnapshotParts } from './snapshotParts';
import { FULL_SYNC_BURST_MS, fullSyncReplyCache } from './fullSyncReplyCache';
import { DurableObject } from 'cloudflare:workers';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import {
  base64ToBytes,
  decodeControlFrame,
  encodeControlFrame,
  encodePrefixedFrame,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_LIVE,
  MSG_SYNC
} from '../../src/lib/collab/collabFrameProtocol';
import {
  generateSaltHex,
  generateSecureToken,
  hashRoomPassword,
  verifyRoomPassword
} from './collabProtocol';

const COMPACT_UPDATE_THRESHOLD = 100;
const OVERSIZED_SNAPSHOT_RETRY_MS = 15_000;
const LARGE_SNAPSHOT_BYTES = 256 * 1024;
const IDLE_REPLAY_BYTES = 32 * 1024;
const IDLE_REPLAY_UPDATES = 48;
const AUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ROOM_TOKENS = 256;
const MAX_ROOM_PASSWORD_LENGTH = 256;
const MAX_FAILED_WS_AUTH_ATTEMPTS = 10;
const MAX_CLIENT_CLOCKS_PER_SOCKET = 32;
const MAX_AWARENESS_BYTES = 16 * 1024;

interface SocketFlags {
  authed: boolean;
  liveBatch: boolean;
  compactTransform: boolean;
}

interface SocketAttachment {
  authed: boolean;
  liveBatch?: boolean;
  compactTransform?: boolean;
  failedAuthAttempts?: number;
  clientClocks: Record<string, number>;
}

type RoomMetaRow = {
  password_salt: string | null;
  password_hash: string | null;
  created_at: number;
  updated_at: number;
};

type SnapshotRow = {
  state: ArrayBuffer;
};

type UpdateRow = {
  payload: ArrayBuffer;
};

type JournalRow = UpdateRow & { seq: number };
type TokenRow = {
  expires_at: number;
};

export interface InitRoomInput {
  password?: string;
  initialState?: Uint8Array;
  initialStateBase64?: string;
}

export interface InitRoomResult {
  hasPassword: boolean;
  authToken: string;
}

export interface RoomInfoResult {
  exists: boolean;
  hasPassword: boolean;
  peerCount: number;
}

export type AuthenticateRoomResult =
  | { ok: true; authToken: string }
  | { ok: false };

function readSocketFlags(ws: WebSocket): SocketFlags {
  const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
  return {
    authed: Boolean(raw?.authed),
    liveBatch: raw?.liveBatch === true,
    compactTransform: raw?.compactTransform === true
  };
}

function readAttachment(ws: WebSocket): SocketAttachment {
  const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
  const rawClocks = raw?.clientClocks && typeof raw.clientClocks === 'object' ? raw.clientClocks : {};
  const clientClocks: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawClocks)) {
    if (typeof v === 'number' && Number.isFinite(v)) clientClocks[k] = v;
  }
  const failedAuthAttempts = typeof raw?.failedAuthAttempts === 'number' && Number.isFinite(raw.failedAuthAttempts)
    ? Math.max(0, Math.floor(raw.failedAuthAttempts))
    : 0;
  return {
    authed: Boolean(raw?.authed),
    liveBatch: raw?.liveBatch === true,
    compactTransform: raw?.compactTransform === true,
    ...(failedAuthAttempts > 0 ? { failedAuthAttempts } : {}),
    clientClocks
  };
}

function writeAttachment(ws: WebSocket, next: SocketAttachment): void {
  ws.serializeAttachment(next);
}

function asUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function encodePendingUpdate(store: Y.Doc['store']): Uint8Array | null {
  const structs = store.pendingStructs?.update;
  const deletions = store.pendingDs;
  return structs && deletions ? Y.mergeUpdatesV2([structs, deletions]) : structs ?? deletions;
}

function isOversizedSqliteWrite(error: unknown): boolean {
  return error instanceof Error && error.message.endsWith(': SQLITE_TOOBIG');
}


export class CollabRoomDurableObject<E = unknown> extends DurableObject<E> {
  private doc: Y.Doc | null = null;
  private pendingUpdateCount = 0;
  private pendingUpdateBytes = 0;
  private snapshotBytes = 0;
  private lastFullSyncAt = -Infinity;
  private durablePending: Uint8Array | null = null;
  private compactionScheduled = false;
  private compactionRetryAfter = -Infinity;
  private retrySplitOnClose = false;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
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
          token TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
    });
  }

  private getRoomMeta(): RoomMetaRow | null {
    const rows = this.ctx.storage.sql
      .exec<RoomMetaRow>('SELECT password_salt, password_hash, created_at, updated_at FROM room_meta WHERE id = 1')
      .toArray();
    return rows[0] ?? null;
  }

  private issueAuthToken(now = Date.now()): string {
    const token = generateSecureToken();
    const expiresAt = now + AUTH_TOKEN_TTL_MS;
    this.ctx.storage.sql.exec('DELETE FROM room_tokens WHERE expires_at < ?', now);
    this.ctx.storage.sql.exec('INSERT INTO room_tokens (token, expires_at) VALUES (?, ?)', token, expiresAt);
    this.ctx.storage.sql.exec(
      'DELETE FROM room_tokens WHERE token NOT IN (SELECT token FROM room_tokens ORDER BY expires_at DESC LIMIT ?)',
      MAX_ROOM_TOKENS
    );
    return token;
  }

  private verifyAuthToken(token: string | undefined): boolean {
    if (!token) return false;
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec<TokenRow>('SELECT expires_at FROM room_tokens WHERE token = ?', token)
      .toArray();
    if (!rows.length) return false;
    if (rows[0].expires_at < now) {
      this.ctx.storage.sql.exec('DELETE FROM room_tokens WHERE token = ?', token);
      return false;
    }
    return true;
  }

  private ensureDocLoaded(): Y.Doc {
    if (this.doc) return this.doc;
    const doc = new Y.Doc();
    const snapshotRows = this.ctx.storage.sql
      .exec<SnapshotRow>('SELECT state FROM y_snapshots WHERE id = 1')
      .toArray();
    const snapshot = snapshotRows[0]?.state;
    this.snapshotBytes = snapshot?.byteLength ?? 0;
    if (snapshot) Y.applyUpdate(doc, asUint8Array(snapshot), 'storage');
    const updateRows = this.ctx.storage.sql
      .exec<JournalRow>('SELECT seq, payload FROM y_updates ORDER BY seq ASC')
      .toArray();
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
    this.durablePending = encodePendingUpdate(doc.store);
    this.doc = doc;
    return doc;
  }

  private appendUpdateRow(update: Uint8Array, now: number, seq: number | null = null): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO y_updates (payload, created_at, seq) VALUES (?, ?, ?)',
      update,
      now,
      seq
    );
  }

  private persistUpdate(update: Uint8Array): void {
    this.appendUpdateRow(update, Date.now());
    this.pendingUpdateCount += 1;
    this.pendingUpdateBytes += update.byteLength;
  }

  private persistSyncUpdates(doc: Y.Doc, applied: Uint8Array[], pending: Uint8Array | null, payload: Uint8Array): void {
    const pendingChanged = !equalBytes(pending, this.durablePending);
    const append = () => {
      for (const update of applied) this.persistUpdate(update);
      if (!pendingChanged) return;
      if (pending) {
        this.ctx.storage.sql.exec(
          'INSERT INTO y_pending (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload',
          pending
        );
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
      const oversized = (pending?.byteLength ?? 0) > SNAPSHOT_PART_BYTES ||
        applied.some(update => update.byteLength > SNAPSHOT_PART_BYTES);
      if (!isOversizedSqliteWrite(error) || !oversized) throw error;
      // The preceding unresolved state is already durable. The original
      // V1 increment replays both applied and pending changes; avoid
      // rewriting the oversized checkpoint or duplicating the applied rows.
      // Bound this journal tail using the existing idle replay limits.
      if (pendingChanged && pending && this.durablePending &&
          this.pendingUpdateCount < IDLE_REPLAY_UPDATES &&
          this.pendingUpdateBytes + payload.byteLength <= IDLE_REPLAY_BYTES) {
        const decoder = decoding.createDecoder(payload);
        const type = decoding.readVarUint(decoder);
        if (type === syncProtocol.messageYjsUpdate || type === syncProtocol.messageYjsSyncStep2) {
          this.persistUpdate(decoding.readVarUint8Array(decoder));
          this.durablePending = pending;
          return;
        }
      }
      this.commitWithSnapshot(Y.encodeStateAsUpdate(doc), Date.now(), write => write());
    }
    this.durablePending = pending;
  }

  private scheduleCompaction(): void {
    if (this.pendingUpdateCount < COMPACT_UPDATE_THRESHOLD || this.compactionScheduled ||
        Date.now() < this.compactionRetryAfter) return;
    this.compactionScheduled = true;
    this.ctx.waitUntil(new Promise<void>(resolve => {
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
    }));
  }

  private compactPersistedRoom(idle = false): void {
    if (Date.now() < this.compactionRetryAfter && !(idle && this.retrySplitOnClose)) return;
    this.retrySplitOnClose = false;
    try {
      this.compactUpdates(idle);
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
    tail.forEach((part, index) => { this.appendUpdateRow(part, now, index - tail.length); });
    // The snapshot already includes unresolved structs and deletions.
    if (this.durablePending) this.ctx.storage.sql.exec('DELETE FROM y_pending WHERE id = 1');
    this.ctx.storage.sql.exec('UPDATE room_meta SET updated_at = ? WHERE id = 1', now);
  }

  private markSnapshotPersisted(bytes: number): void {
    this.pendingUpdateCount = 0;
    this.pendingUpdateBytes = 0;
    this.snapshotBytes = bytes;
    this.compactionRetryAfter = -Infinity;
    this.retrySplitOnClose = false;
  }

  private commitWithSnapshot<T>(
    snapshot: Uint8Array | null,
    now: number,
    operation: (write: () => void) => T,
    allowSplit = true
  ): T {
    const commit = (first: Uint8Array | null, tail?: readonly Uint8Array[]) =>
      this.ctx.storage.transactionSync(() => operation(() => {
        if (first) this.writeSnapshot(first, now, tail);
      }));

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

  private compactUpdates(idle: boolean): void {
    const merged = Y.encodeStateAsUpdate(this.ensureDocLoaded());
    this.commitWithSnapshot(merged, Date.now(), (write) => write(), idle);
  }

  async initRoom(input: InitRoomInput = {}): Promise<InitRoomResult> {
    if (input.password !== undefined && input.password.length > MAX_ROOM_PASSWORD_LENGTH) {
      throw new Error(`Password cannot exceed ${MAX_ROOM_PASSWORD_LENGTH} characters`);
    }
    const trimmedPassword = input.password?.trim() ?? '';
    const salt = trimmedPassword && !this.getRoomMeta() ? generateSaltHex() : null;
    const hash = salt ? await hashRoomPassword(trimmedPassword, salt) : null;
    // Password hashing yields; use the metadata that exists at commit time.
    const existing = this.getRoomMeta();
    const now = Date.now();
    const initial = input.initialState
      ? asUint8Array(input.initialState)
      : input.initialStateBase64
        ? base64ToBytes(input.initialStateBase64)
        : null;
    const doc = initial?.length ? this.ensureDocLoaded() : null;

    try {
      let merged: Uint8Array | null = null;
      if (doc && initial) {
        fullSyncReplyCache.invalidate(doc);
        Y.applyUpdate(doc, initial, 'init');
        merged = Y.encodeStateAsUpdate(doc);
      }
      const authToken = this.commitWithSnapshot(merged, now, (write) => {
        if (!existing) {
          this.ctx.storage.sql.exec(
            'INSERT INTO room_meta (id, password_salt, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?, ?)',
            salt, hash, now, now
          );
        }
        write();
        return this.issueAuthToken(now);
      });
      return { hasPassword: Boolean(existing ? existing.password_hash : hash), authToken };
    } catch (error) {
      // Initial state is applied in memory before the SQL transaction can commit.
      if (doc) {
        this.doc = null;
        doc.destroy();
      }
      throw error;
    }
  }

  async getRoomInfo(): Promise<RoomInfoResult> {
    const meta = this.getRoomMeta();
    const sockets = this.ctx.getWebSockets();
    const peerCount = sockets.filter((ws) => readSocketFlags(ws).authed).length;
    return {
      exists: Boolean(meta),
      hasPassword: Boolean(meta?.password_hash),
      peerCount
    };
  }

  async authenticate(password: string): Promise<AuthenticateRoomResult> {
    if (password.length > MAX_ROOM_PASSWORD_LENGTH) return { ok: false };
    const meta = this.getRoomMeta();
    if (!meta) return { ok: false };
    if (!meta.password_hash || !meta.password_salt) {
      return { ok: true, authToken: this.issueAuthToken() };
    }
    const valid = await verifyRoomPassword(password.trim(), meta.password_salt, meta.password_hash);
    if (!valid) return { ok: false };
    return { ok: true, authToken: this.issueAuthToken() };
  }

  private sendAuthOk(ws: WebSocket, hasPassword: boolean): void {
    this.safeSend(ws, encodeControlFrame({
      type: 'auth-ok',
      live: 1,
      liveBatch: true,
      compactTransform: true,
      hasPassword,
      placementProtocol: COMPACT_PLACEMENT_PROTOCOL
    }));
  }

  private sendSyncStep1(ws: WebSocket): void {
    const doc = this.ensureDocLoaded();
    const encoder = encoding.createEncoder();
    syncProtocol.writeSyncStep1(encoder, doc);
    this.safeSend(ws, encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(encoder)));
  }

  private readonly motionRelay = createLiveMotionRelay(
    () => this.ctx.getWebSockets().flatMap(socket => {
      const state = readSocketFlags(socket);
      return state.authed ? [{ socket, batch: state.liveBatch }] : [];
    }),
    (socket, frame) => this.safeSend(socket, frame),
    () => this.ctx.getWebSockets().length
  );

  private broadcastToOthers(sender: WebSocket, frame: Uint8Array, legacyFallback?: () => Uint8Array): void {
    let legacy: Uint8Array | undefined;
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === sender) continue;
      const state = readSocketFlags(peer);
      if (!state.authed) continue;
      if (!state.compactTransform && legacyFallback) {
        legacy ??= legacyFallback();
        this.safeSend(peer, legacy);
      } else {
        this.safeSend(peer, frame);
      }
    }
  }

  private broadcastAwarenessRemoval(sender: WebSocket, clientClocks: Record<string, number>): void {
    const validEntries: Array<[number, number]> = [];
    for (const [rawId, clock] of Object.entries(clientClocks)) {
      const clientId = Number(rawId);
      if (!Number.isFinite(clientId) || !Number.isFinite(clock)) continue;
      validEntries.push([clientId, clock]);
    }
    if (!validEntries.length) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, validEntries.length);
    for (const [clientId, clock] of validEntries) {
      encoding.writeVarUint(enc, clientId);
      encoding.writeVarUint(enc, clock + 1);
      encoding.writeVarString(enc, 'null');
    }
    this.broadcastToOthers(sender, encodePrefixedFrame(MSG_AWARENESS, encoding.toUint8Array(enc)));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const url = new URL(request.url);
    const roomId = url.pathname.split('/').at(-2) ?? '';
    if (!supportsPlacementRoom(url, roomId)) return new Response(PLACEMENT_UPGRADE_MESSAGE, { status: 426 });
    const meta = this.getRoomMeta();
    if (!meta) return new Response('Room not found', { status: 404 });
    const hasPassword = Boolean(meta.password_hash);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    writeAttachment(server, { authed: !hasPassword, clientClocks: {} });

    if (hasPassword) {
      server.send(encodeControlFrame({ type: 'auth-required' }));
    } else {
      this.sendAuthOk(server, false);
      this.sendSyncStep1(server);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const bytes = typeof message === 'string'
      ? new TextEncoder().encode(message)
      : new Uint8Array(message);
    if (bytes.length < 1) return;

    const frameType = bytes[0];
    const payload = bytes.subarray(1);
    const attachment = readAttachment(ws);

    if (frameType === MSG_CONTROL) {
      await this.handleControlMessage(ws, payload, attachment);
      return;
    }

    if (!attachment.authed) {
      this.safeSend(ws, encodeControlFrame({ type: 'auth-required' }));
      return;
    }

    if (frameType === MSG_LIVE || frameType === QUEUED_LIVE) {
      this.handleLiveMessage(ws, frameType, bytes, payload, attachment);
      return;
    }
    if (frameType === MSG_SYNC) {
      this.handleSyncMessage(ws, payload);
      return;
    }
    if (frameType === MSG_AWARENESS) {
      this.handleAwarenessMessage(ws, bytes, payload, attachment);
    }
  }

  private async handleControlMessage(
    ws: WebSocket,
    payload: Uint8Array,
    attachment: SocketAttachment
  ): Promise<void> {
    const control = decodeControlFrame(payload);
    if (control?.type === 'compact-transform-ready' && attachment.authed) {
      writeAttachment(ws, { ...attachment, compactTransform: true });
      return;
    }
    if (control?.type === 'live-batch-ready' && attachment.authed) {
      writeAttachment(ws, { ...attachment, liveBatch: true });
      return;
    }
    if (!control || control.type !== 'auth' || attachment.authed) return;

    const meta = this.getRoomMeta();
    if (!meta) {
      this.safeSend(ws, encodeControlFrame({ type: 'error', message: 'Room not found' }));
      this.safeClose(ws, 1008, 'Room not found');
      return;
    }
    const hasPassword = Boolean(meta.password_hash);
    let ok = !hasPassword;
    const controlToken = typeof control.token === 'string' ? control.token : undefined;
    const controlPassword = typeof control.password === 'string' ? control.password : undefined;
    if (!ok && this.verifyAuthToken(controlToken)) {
      ok = true;
    } else if (
      !ok &&
      controlPassword &&
      controlPassword.length <= MAX_ROOM_PASSWORD_LENGTH &&
      meta.password_salt &&
      meta.password_hash
    ) {
      ok = await verifyRoomPassword(controlPassword.trim(), meta.password_salt, meta.password_hash);
    }

    if (!ok) {
      const latest = readAttachment(ws);
      const nextAttempts = (latest.failedAuthAttempts ?? 0) + 1;
      writeAttachment(ws, { ...latest, failedAuthAttempts: nextAttempts });
      this.safeSend(ws, encodeControlFrame({ type: 'auth-error', message: 'Invalid room password' }));
      if (nextAttempts >= MAX_FAILED_WS_AUTH_ATTEMPTS) {
        this.safeClose(ws, 1008, 'Too many failed authentication attempts');
      }
      return;
    }
    const latestAttachment = readAttachment(ws);
    if (latestAttachment.authed) return;
    writeAttachment(ws, { ...latestAttachment, authed: true, failedAuthAttempts: 0 });
    this.sendAuthOk(ws, hasPassword);
    this.sendSyncStep1(ws);
  }

  private handleLiveMessage(
    ws: WebSocket,
    frameType: number,
    bytes: Uint8Array,
    payload: Uint8Array,
    attachment: SocketAttachment
  ): void {
    if (bytes.length > LIVE_MOTION_LIMIT) return;
    try {
      const decoder = decoding.createDecoder(payload);
      const id = decoding.readVarUint(decoder);
      if (!Object.hasOwn(attachment.clientClocks, id)) return;
      if (frameType === MSG_LIVE) {
        const start = decoder.pos;
        decoding.readVarUint(decoder);
        const flags = decoding.readUint8(decoder);
        if (isCompactTransformFlags(flags)) {
          if (!attachment.compactTransform) return;
          const toLegacy = compactRelay(bytes, start + 1);
          if (!toLegacy) return;
          this.motionRelay.discard(ws);
          this.broadcastToOthers(ws, bytes, toLegacy);
          return;
        }
      }
      if (frameType === QUEUED_LIVE) {
        if (!attachment.liveBatch || !isQueueableMotion(bytes)) return;
        const frame = bytes.slice();
        frame[0] = MSG_LIVE;
        this.motionRelay.enqueue(ws, frame);
      } else {
        this.motionRelay.discard(ws);
        this.broadcastToOthers(ws, bytes);
      }
    } catch { /* Ignore malformed presence frames. */ }
  }

  private handleSyncMessage(ws: WebSocket, payload: Uint8Array): void {
    this.motionRelay.discard(ws);
    const doc = this.ensureDocLoaded();
    // Canonical Step1 with an empty state vector. All other frames still
    // go through the regular decoder (including alternate encodings).
    const fullSync = payload.length === 3 && payload[0] === syncProtocol.messageYjsSyncStep1 &&
      payload[1] === 1 && payload[2] === 0;
    let burst = false;
    if (fullSync) {
      const now = Date.now();
      burst = now - this.lastFullSyncAt < FULL_SYNC_BURST_MS;
      this.lastFullSyncAt = now;
      const cached = fullSyncReplyCache.get(doc, now);
      if (cached) {
        this.safeSend(ws, cached);
        return;
      }
    } else if (payload[0] !== syncProtocol.messageYjsSyncStep1) {
      // A pending-only update can change a full reply without a Yjs event.
      fullSyncReplyCache.invalidate(doc);
    }
    const decoder = decoding.createDecoder(payload);
    const replyEncoder = encoding.createEncoder();

    const oldStructs = doc.store.pendingStructs?.update;
    const oldDeletions = doc.store.pendingDs;
    const applied: Uint8Array[] = [];
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === ws) applied.push(update);
    };

    doc.on('update', onUpdate);
    try {
      syncProtocol.readSyncMessage(decoder, replyEncoder, doc, ws, error => { throw error; });
      // Yjs does not emit an update event for missing dependencies. Store
      // just that unresolved state in one row rather than logging resends.
      const pending = oldStructs !== doc.store.pendingStructs?.update || oldDeletions !== doc.store.pendingDs
        ? encodePendingUpdate(doc.store)
        : this.durablePending;
      this.persistSyncUpdates(doc, applied, pending, payload);
    } catch (error) {
      // The in-memory clocks may be ahead of SQL after a failed write.
      this.doc = null;
      doc.destroy();
      console.error('Collaboration sync failed', error);
      this.safeClose(ws, 1011, 'Room sync failed');
      return;
    } finally {
      doc.off('update', onUpdate);
    }

    for (const update of applied) {
      const broadcastEncoder = encoding.createEncoder();
      syncProtocol.writeUpdate(broadcastEncoder, update);
      this.broadcastToOthers(ws, encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(broadcastEncoder)));
    }
    if (applied.length) this.scheduleCompaction();

    if (encoding.length(replyEncoder) > 0) {
      const reply = encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEncoder));
      if (burst) fullSyncReplyCache.set(doc, reply, Date.now());
      this.safeSend(ws, reply);
    }
  }

  private handleAwarenessMessage(
    ws: WebSocket,
    bytes: Uint8Array,
    payload: Uint8Array,
    attachment: SocketAttachment
  ): void {
    if (bytes.length > MAX_AWARENESS_BYTES) return;
    this.motionRelay.discard(ws);
    // Track client IDs + clocks announced on this socket so we can remove them on disconnect.
    try {
      const decoder = decoding.createDecoder(payload);
      const count = decoding.readVarUint(decoder);
      const nextClocks = { ...attachment.clientClocks };
      let clockCount = Object.keys(nextClocks).length;
      let changed = false;
      for (let i = 0; i < count; i += 1) {
        const clientId = decoding.readVarUint(decoder);
        const clock = decoding.readVarUint(decoder);
        const stateJson = decoding.readVarString(decoder);
        const key = String(clientId);
        if (stateJson === 'null') {
          if (key in nextClocks) {
            delete nextClocks[key];
            clockCount -= 1;
            changed = true;
          }
        } else if (key in nextClocks) {
          if (nextClocks[key] !== clock) {
            nextClocks[key] = clock;
            changed = true;
          }
        } else if (clockCount < MAX_CLIENT_CLOCKS_PER_SOCKET) {
          nextClocks[key] = clock;
          clockCount += 1;
          changed = true;
        }
      }
      if (changed) {
        writeAttachment(ws, { ...attachment, clientClocks: nextClocks });
      }
    } catch {
      // Drop malformed awareness frames instead of rebroadcasting invalid bytes.
      return;
    }
    this.broadcastToOthers(ws, bytes);
  }

  private canSkipIdleCompaction(
    hasPending: boolean,
    pendingCount: number,
    pendingBytes: number,
    snapshotBytes: number
  ): boolean {
    return (
      !hasPending &&
      snapshotBytes >= LARGE_SNAPSHOT_BYTES &&
      pendingCount <= IDLE_REPLAY_UPDATES &&
      pendingBytes <= IDLE_REPLAY_BYTES
    );
  }

  private safeSend(ws: WebSocket, frame: Uint8Array): void {
    try {
      ws.send(frame);
    } catch { /* Closed socket. */ }
  }

  private safeClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch { /* Closed socket. */ }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.motionRelay.discard(ws);
    const attachment = readAttachment(ws);
    if (Object.keys(attachment.clientClocks).length > 0) {
      this.broadcastAwarenessRemoval(ws, attachment.clientClocks);
    }
    if (this.ctx.getWebSockets().some((peer) => peer !== ws)) return;
    if (this.doc) fullSyncReplyCache.invalidate(this.doc);
    this.lastFullSyncAt = -Infinity;
    if (!this.doc) {
      const journal = this.ctx.storage.sql
        .exec<{ count: number; bytes: number }>(
          'SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(payload)), 0) AS bytes FROM y_updates WHERE seq > 0'
        )
        .one();
      if (journal.count === 0) return;
      const hasPending = this.ctx.storage.sql.exec('SELECT 1 FROM y_pending WHERE id = 1').toArray().length > 0;
      if (!hasPending && journal.count <= IDLE_REPLAY_UPDATES && journal.bytes <= IDLE_REPLAY_BYTES) {
        const snap = this.ctx.storage.sql
          .exec<{ bytes: number }>(
            'SELECT COALESCE((SELECT LENGTH(state) FROM y_snapshots WHERE id = 1), 0) + COALESCE((SELECT SUM(LENGTH(payload)) FROM y_updates WHERE seq < 0), 0) AS bytes'
          )
          .one();
        if (this.canSkipIdleCompaction(false, journal.count, journal.bytes, snap.bytes)) return;
      }
      this.compactPersistedRoom(true);
      return;
    }
    if (this.pendingUpdateCount === 0) return;
    // The journal is already durable. Replay a bounded small tail rather
    // than rewriting a large snapshot just because everyone left.
    if (this.canSkipIdleCompaction(
      Boolean(this.durablePending),
      this.pendingUpdateCount,
      this.pendingUpdateBytes,
      this.snapshotBytes
    )) return;
    this.compactPersistedRoom(true);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}
