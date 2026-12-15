import { isQueueableMotion, QUEUED_LIVE } from '../../src/lib/collab/liveBatch';
import { createLiveMotionRelay } from './liveMotionRelay';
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
const AUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

interface SocketAttachment {
  authed: boolean;
  liveBatch?: boolean;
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

type TokenRow = {
  expires_at: number;
};

export interface InitRoomInput {
  password?: string;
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

function readAttachment(ws: WebSocket): SocketAttachment {
  const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
  const rawClocks = raw?.clientClocks && typeof raw.clientClocks === 'object' ? raw.clientClocks : {};
  const clientClocks: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawClocks)) {
    if (typeof v === 'number' && Number.isFinite(v)) clientClocks[k] = v;
  }
  return {
    authed: Boolean(raw?.authed),
    liveBatch: raw?.liveBatch === true,
    clientClocks
  };
}

function writeAttachment(ws: WebSocket, next: SocketAttachment): void {
  ws.serializeAttachment(next);
}

function asUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

export class CollabRoomDurableObject<E = unknown> extends DurableObject<E> {
  private doc: Y.Doc | null = null;
  private pendingUpdateCount = 0;
  private compactionScheduled = false;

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

  private ensureRoomMeta(now = Date.now()): RoomMetaRow {
    const existing = this.getRoomMeta();
    if (existing) return existing;
    this.ctx.storage.sql.exec(
      'INSERT INTO room_meta (id, password_salt, password_hash, created_at, updated_at) VALUES (1, NULL, NULL, ?, ?)',
      now,
      now
    );
    return { password_salt: null, password_hash: null, created_at: now, updated_at: now };
  }

  private issueAuthToken(now = Date.now()): string {
    const token = generateSecureToken();
    const expiresAt = now + AUTH_TOKEN_TTL_MS;
    this.ctx.storage.sql.exec('DELETE FROM room_tokens WHERE expires_at < ?', now);
    this.ctx.storage.sql.exec('INSERT INTO room_tokens (token, expires_at) VALUES (?, ?)', token, expiresAt);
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
    if (snapshotRows.length > 0 && snapshotRows[0].state) {
      Y.applyUpdate(doc, asUint8Array(snapshotRows[0].state), 'storage');
    }
    const updateRows = this.ctx.storage.sql
      .exec<UpdateRow>('SELECT payload FROM y_updates ORDER BY seq ASC')
      .toArray();
    for (const row of updateRows) {
      if (row.payload) {
        Y.applyUpdate(doc, asUint8Array(row.payload), 'storage');
      }
    }
    this.pendingUpdateCount = updateRows.length;
    this.doc = doc;
    return doc;
  }

  private persistUpdate(update: Uint8Array): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      'INSERT INTO y_updates (payload, created_at) VALUES (?, ?)',
      update,
      now
    );
    this.pendingUpdateCount += 1;
  }

  private scheduleCompaction(): void {
    if (this.pendingUpdateCount < COMPACT_UPDATE_THRESHOLD || this.compactionScheduled) return;
    this.compactionScheduled = true;
    this.ctx.waitUntil(new Promise<void>(resolve => {
      setTimeout(() => {
        this.compactionScheduled = false;
        try {
          if (this.pendingUpdateCount >= COMPACT_UPDATE_THRESHOLD) this.compactUpdates();
        } catch (error) {
          console.error('Collaboration snapshot compaction failed', error);
        } finally {
          resolve();
        }
      }, 0);
    }));
  }

  private compactUpdates(): void {
    const doc = this.ensureDocLoaded();
    const merged = Y.encodeStateAsUpdate(doc);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        'INSERT INTO y_snapshots (id, state, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at',
        merged,
        now
      );
      this.ctx.storage.sql.exec('DELETE FROM y_updates');
      this.ctx.storage.sql.exec('UPDATE room_meta SET updated_at = ? WHERE id = 1', now);
    });
    this.pendingUpdateCount = 0;
  }

  async initRoom(input: InitRoomInput = {}): Promise<InitRoomResult> {
    const now = Date.now();
    const existing = this.getRoomMeta();
    const trimmedPassword = input.password?.trim() ?? '';
    let hasPassword = Boolean(existing?.password_hash);

    if (!existing) {
      let saltHex: string | null = null;
      let hashHex: string | null = null;
      if (trimmedPassword) {
        saltHex = generateSaltHex();
        hashHex = await hashRoomPassword(trimmedPassword, saltHex);
        hasPassword = true;
      }
      this.ctx.storage.sql.exec(
        'INSERT INTO room_meta (id, password_salt, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?, ?)',
        saltHex,
        hashHex,
        now,
        now
      );
    }

    if (input.initialStateBase64) {
      const initialBytes = base64ToBytes(input.initialStateBase64);
      if (initialBytes.length > 0) {
        const doc = this.ensureDocLoaded();
        Y.applyUpdate(doc, initialBytes, 'init');
        this.compactUpdates();
      }
    }

    const authToken = this.issueAuthToken(now);
    return { hasPassword, authToken };
  }

  async getRoomInfo(): Promise<RoomInfoResult> {
    const meta = this.getRoomMeta();
    const sockets = this.ctx.getWebSockets();
    const peerCount = sockets.filter((ws) => readAttachment(ws).authed).length;
    return {
      exists: Boolean(meta),
      hasPassword: Boolean(meta?.password_hash),
      peerCount
    };
  }

  async authenticate(password: string): Promise<AuthenticateRoomResult> {
    const meta = this.getRoomMeta();
    if (!meta) return { ok: false };
    if (!meta.password_hash || !meta.password_salt) {
      return { ok: true, authToken: this.issueAuthToken() };
    }
    const valid = await verifyRoomPassword(password.trim(), meta.password_salt, meta.password_hash);
    if (!valid) return { ok: false };
    return { ok: true, authToken: this.issueAuthToken() };
  }

  private sendSyncStep1(ws: WebSocket): void {
    const doc = this.ensureDocLoaded();
    const encoder = encoding.createEncoder();
    syncProtocol.writeSyncStep1(encoder, doc);
    ws.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(encoder)));
  }

  private readonly motionRelay = createLiveMotionRelay(
    () => this.ctx.getWebSockets().flatMap(socket => {
      const state = readAttachment(socket);
      return state.authed ? [{ socket, batch: state.liveBatch === true }] : [];
    }),
    (socket, frame) => { try { socket.send(frame); } catch { /* Closed socket. */ } },
    () => this.ctx.getWebSockets().length
  );

  private broadcastToOthers(sender: WebSocket, frame: Uint8Array): void {
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === sender) continue;
      if (!readAttachment(peer).authed) continue;
      try {
        peer.send(frame);
      } catch {
        // Ignore broken peer sockets; close handler will clean them up.
      }
    }
  }

  private broadcastAwarenessRemoval(sender: WebSocket, clientClocks: Record<string, number>): void {
    const entries = Object.entries(clientClocks);
    if (!entries.length) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, entries.length);
    for (const [rawId, clock] of entries) {
      const clientId = Number(rawId);
      if (!Number.isFinite(clientId)) continue;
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

    const meta = this.ensureRoomMeta();
    const hasPassword = Boolean(meta.password_hash);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    writeAttachment(server, { authed: !hasPassword, clientClocks: {} });

    if (hasPassword) {
      server.send(encodeControlFrame({ type: 'auth-required' }));
    } else {
      server.send(encodeControlFrame({ type: 'auth-ok', live: 1, liveBatch: true, hasPassword: false }));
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
      const control = decodeControlFrame(payload);
      if (control?.type === 'live-batch-ready' && attachment.authed) {
        writeAttachment(ws, { ...attachment, liveBatch: true });
        return;
      }
      if (!control || control.type !== 'auth') return;
      const meta = this.ensureRoomMeta();
      const hasPassword = Boolean(meta.password_hash);
      let ok = !hasPassword;
      if (!ok && this.verifyAuthToken(control.token)) {
        ok = true;
      } else if (!ok && control.password && meta.password_salt && meta.password_hash) {
        ok = await verifyRoomPassword(control.password.trim(), meta.password_salt, meta.password_hash);
      }

      if (!ok) {
        ws.send(encodeControlFrame({ type: 'auth-error', message: 'Invalid room password' }));
        return;
      }
      writeAttachment(ws, { ...attachment, authed: true });
      ws.send(encodeControlFrame({ type: 'auth-ok', live: 1, liveBatch: true, hasPassword }));
      this.sendSyncStep1(ws);
      return;
    }

    if (!attachment.authed) {
      ws.send(encodeControlFrame({ type: 'auth-required' }));
      return;
    }

    if (frameType === MSG_LIVE || frameType === QUEUED_LIVE) {
      if (bytes.length > 1048576) return;
      try {
        const id = decoding.readVarUint(decoding.createDecoder(payload));
        if (!Object.hasOwn(attachment.clientClocks, id)) return;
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
      return;
    }
    if (frameType === MSG_SYNC) {
      this.motionRelay.discard(ws);
      const doc = this.ensureDocLoaded();
      const decoder = decoding.createDecoder(payload);
      const replyEncoder = encoding.createEncoder();

      // Persist incoming Yjs update BEFORE broadcasting (persist-first rule).
      const onUpdate = (update: Uint8Array, origin: unknown) => {
        if (origin !== ws) return;
        this.persistUpdate(update);
        const broadcastEncoder = encoding.createEncoder();
        syncProtocol.writeUpdate(broadcastEncoder, update);
        this.broadcastToOthers(ws, encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(broadcastEncoder)));
        this.scheduleCompaction();
      };

      doc.on('update', onUpdate);
      try {
        // y-protocols otherwise logs and swallows errors from update listeners.
        syncProtocol.readSyncMessage(decoder, replyEncoder, doc, ws, error => { throw error; });
      } catch (error) {
        // Applying an update advances Yjs clocks before the SQL insert. Never
        // acknowledge or compact those clocks after a failed write. Reload from
        // durable state on the next exchange so the sender can replay its diff.
        this.doc = null;
        doc.destroy();
        console.error('Collaboration sync failed', error);
        ws.close(1011, 'Room sync failed');
        return;
      } finally {
        doc.off('update', onUpdate);
      }

      if (encoding.length(replyEncoder) > 0) {
        ws.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEncoder)));
      }
      return;
    }

    if (frameType === MSG_AWARENESS) {
      this.motionRelay.discard(ws);
      // Track client IDs + clocks announced on this socket so we can remove them on disconnect.
      try {
        const decoder = decoding.createDecoder(payload);
        const count = decoding.readVarUint(decoder);
        const nextClocks = { ...attachment.clientClocks };
        let changed = false;
        for (let i = 0; i < count; i += 1) {
          const clientId = decoding.readVarUint(decoder);
          const clock = decoding.readVarUint(decoder);
          const stateJson = decoding.readVarString(decoder);
          const key = String(clientId);
          if (stateJson === 'null') {
            if (key in nextClocks) {
              delete nextClocks[key];
              changed = true;
            }
          } else if (nextClocks[key] !== clock) {
            nextClocks[key] = clock;
            changed = true;
          }
        }
        if (changed) {
          writeAttachment(ws, { ...attachment, clientClocks: nextClocks });
        }
      } catch {
        // Forward valid awareness updates even if parsing metadata fails.
      }
      this.broadcastToOthers(ws, bytes);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.motionRelay.discard(ws);
    const attachment = readAttachment(ws);
    if (Object.keys(attachment.clientClocks).length > 0) {
      this.broadcastAwarenessRemoval(ws, attachment.clientClocks);
    }
    if (this.pendingUpdateCount > 0 && this.ctx.getWebSockets().length <= 1) {
      this.compactUpdates();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}
