import { DurableObject } from 'cloudflare:workers';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { isCompactTransformFlags, LIVE_MOTION_LIMIT } from '../../src/lib/collab/compactTransformProtocol';
import { compactRelay } from '../../src/lib/collab/compactTransformRelay';
import { COMPACT_PLACEMENT_PROTOCOL, PLACEMENT_UPGRADE_MESSAGE, supportsPlacementRoom } from '../../src/lib/collab/placementRoomProtocol';
import { isQueueableMotion } from '../../src/lib/collab/liveBatch';
import {
  base64ToBytes,
  decodeControlFrame,
  encodeControlFrame,
  encodePrefixedFrame,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_LIVE,
  MSG_SYNC,
  QUEUED_LIVE
} from '../../src/lib/collab/collabFrameProtocol';
import { encodePendingStoreUpdate, getPendingDeleteSet, getPendingStructsUpdate } from '../../src/lib/collab/yjsInternals';
import { generateSaltHex, generateSecureToken, hashRoomPassword, sha256Hex, validateCreateRoomPassword } from './collabProtocol';
import { createLiveMotionRelay } from './liveMotionRelay';
import { FULL_SYNC_BURST_MS, fullSyncReplyCache } from './fullSyncReplyCache';
import { CollabRoomAuth, MAX_FAILED_WS_AUTH_ATTEMPTS, type AuthenticateRoomResult, type RoomTokenRole } from './roomAuth';
import { asUint8Array, CollabRoomStorage, initRoomTables, MAX_ROOM_STORAGE_BYTES, RoomStorageQuotaError } from './roomStorage';

export type { AuthenticateRoomResult, RoomTokenRole };

const MAX_CLIENT_CLOCKS_PER_SOCKET = 32;
const MAX_AWARENESS_BYTES = 16 * 1024;
export const MAX_ROOM_PEERS = 16;
export const MAX_WS_CONTROL_FRAME_BYTES = 64 * 1024;
export const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
export const WS_RATE_LIMIT_PER_SEC = 60;
export const WS_RATE_LIMIT_BURST = 120;
export const ROOM_IDLE_TTL_MS = 3 * 60 * 60 * 1000;
const ALARM_TOUCH_THROTTLE_MS = 60_000;

interface SocketRateBucket {
  tokens: number;
  lastRefillAt: number;
}

interface SocketFlags {
  authed: boolean;
  liveBatch: boolean;
  compactTransform: boolean;
}

interface SocketAttachment {
  authed: boolean;
  role?: RoomTokenRole;
  clientKey?: string;
  liveBatch?: boolean;
  compactTransform?: boolean;
  failedAuthAttempts?: number;
  clientClocks: Record<string, number>;
}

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
  const failedAuthAttempts =
    typeof raw?.failedAuthAttempts === 'number' && Number.isFinite(raw.failedAuthAttempts) ? Math.max(0, Math.floor(raw.failedAuthAttempts)) : 0;
  return {
    authed: Boolean(raw?.authed),
    ...(raw?.role === 'host' || raw?.role === 'editor' ? { role: raw.role } : {}),
    ...(typeof raw?.clientKey === 'string' && raw.clientKey ? { clientKey: raw.clientKey } : {}),
    liveBatch: raw?.liveBatch === true,
    compactTransform: raw?.compactTransform === true,
    ...(failedAuthAttempts > 0 ? { failedAuthAttempts } : {}),
    clientClocks
  };
}

function writeAttachment(ws: WebSocket, next: SocketAttachment): void {
  ws.serializeAttachment(next);
}

export class CollabRoomDurableObject<E = unknown> extends DurableObject<E> {
  private readonly auth: CollabRoomAuth;
  private readonly storage: CollabRoomStorage;
  private readonly rateBuckets = new WeakMap<WebSocket, SocketRateBucket>();
  private lastFullSyncAt = -Infinity;
  private lastAlarmTouchAt = -Infinity;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    this.auth = new CollabRoomAuth(ctx.storage.sql);
    this.storage = new CollabRoomStorage(ctx);
    ctx.blockConcurrencyWhile(async () => {
      initRoomTables(this.ctx.storage.sql);
    });
  }

  private scheduleIdleCleanup(force = false, now = Date.now()): void {
    if (!force && now - this.lastAlarmTouchAt < ALARM_TOUCH_THROTTLE_MS) return;
    this.lastAlarmTouchAt = now;
    if (typeof this.ctx.storage.setAlarm === 'function') {
      void this.ctx.storage.setAlarm(now + ROOM_IDLE_TTL_MS);
    }
  }

  private consumeRateToken(ws: WebSocket, now = Date.now()): boolean {
    let bucket = this.rateBuckets.get(ws);
    if (!bucket) {
      bucket = { tokens: WS_RATE_LIMIT_BURST, lastRefillAt: now };
      this.rateBuckets.set(ws, bucket);
    }
    const elapsedSec = Math.max(0, (now - bucket.lastRefillAt) / 1000);
    bucket.tokens = Math.min(WS_RATE_LIMIT_BURST, bucket.tokens + elapsedSec * WS_RATE_LIMIT_PER_SEC);
    bucket.lastRefillAt = now;
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  async alarm(): Promise<void> {
    if (this.ctx.getWebSockets().length > 0) {
      this.scheduleIdleCleanup(true);
      return;
    }
    this.storage.discardLoadedDoc();
    this.lastFullSyncAt = -Infinity;
    this.lastAlarmTouchAt = -Infinity;
    if (typeof this.ctx.storage.deleteAll === 'function') {
      await this.ctx.storage.deleteAll();
    }
  }

  async initRoom(input: InitRoomInput = {}): Promise<InitRoomResult> {
    const validatedPassword = validateCreateRoomPassword(input.password);
    if (!validatedPassword.ok) {
      throw new Error(validatedPassword.error);
    }
    const trimmedPassword = validatedPassword.value ?? '';
    const salt = trimmedPassword && !this.auth.getRoomMeta() ? generateSaltHex() : null;
    const hash = salt ? await hashRoomPassword(trimmedPassword, salt) : null;
    const token = generateSecureToken();
    const tokenHash = await sha256Hex(token);
    // Password hashing yields; use the metadata that exists at commit time.
    const existing = this.auth.getRoomMeta();
    const now = Date.now();
    const initial = input.initialState ? asUint8Array(input.initialState) : input.initialStateBase64 ? base64ToBytes(input.initialStateBase64) : null;
    if (initial && initial.byteLength > MAX_ROOM_STORAGE_BYTES) {
      throw new RoomStorageQuotaError();
    }
    const doc = initial?.length ? this.storage.ensureDocLoaded() : null;

    try {
      let merged: Uint8Array | null = null;
      if (doc && initial) {
        fullSyncReplyCache.invalidate(doc);
        Y.applyUpdate(doc, initial, 'init');
        merged = Y.encodeStateAsUpdate(doc);
        if (merged.byteLength > MAX_ROOM_STORAGE_BYTES) {
          throw new RoomStorageQuotaError();
        }
      }
      const role: RoomTokenRole = existing ? 'editor' : 'host';
      this.storage.commitWithSnapshot(merged, now, write => {
        if (!existing) {
          this.auth.insertRoomMeta(salt, hash, now);
        }
        write();
        this.auth.storeHashedToken(tokenHash, role, now);
      });
      this.scheduleIdleCleanup(true, now);
      return { hasPassword: Boolean(existing ? existing.password_hash : hash), authToken: token };
    } catch (error) {
      // Initial state is applied in memory before the SQL transaction can commit.
      if (doc) this.storage.discardLoadedDoc(doc);
      throw error;
    }
  }

  async getRoomInfo(): Promise<RoomInfoResult> {
    const meta = this.auth.getRoomMeta();
    const sockets = this.ctx.getWebSockets();
    const peerCount = sockets.filter(ws => readSocketFlags(ws).authed).length;
    return {
      exists: Boolean(meta),
      hasPassword: Boolean(meta?.password_hash),
      peerCount
    };
  }

  async authenticate(password: string, clientKey = 'http'): Promise<AuthenticateRoomResult> {
    return this.auth.authenticatePassword(password, clientKey);
  }

  async revokeToken(token: string): Promise<void> {
    await this.auth.revokeAuthToken(token);
  }

  private sendAuthOk(ws: WebSocket, hasPassword: boolean): void {
    this.safeSend(
      ws,
      encodeControlFrame({
        type: 'auth-ok',
        live: 1,
        liveBatch: true,
        compactTransform: true,
        hasPassword,
        placementProtocol: COMPACT_PLACEMENT_PROTOCOL
      })
    );
  }

  private sendSyncStep1(ws: WebSocket): void {
    const doc = this.storage.ensureDocLoaded();
    const encoder = encoding.createEncoder();
    syncProtocol.writeSyncStep1(encoder, doc);
    this.safeSend(ws, encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(encoder)));
  }

  private readonly motionRelay = createLiveMotionRelay(
    () =>
      this.ctx.getWebSockets().flatMap(socket => {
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
    const meta = this.auth.getRoomMeta();
    if (!meta) return new Response('Room not found', { status: 404 });
    if (this.ctx.getWebSockets().length >= MAX_ROOM_PEERS) {
      return new Response('Room is full', { status: 503 });
    }
    const hasPassword = Boolean(meta.password_hash);
    const clientKey = request.headers.get('CF-Connecting-IP')?.trim() || request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || 'ws';
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    writeAttachment(server, { authed: !hasPassword, clientKey, clientClocks: {} });
    this.scheduleIdleCleanup(true);

    if (hasPassword) {
      server.send(encodeControlFrame({ type: 'auth-required' }));
    } else {
      this.sendAuthOk(server, false);
      this.sendSyncStep1(server);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const bytes = typeof message === 'string' ? new TextEncoder().encode(message) : new Uint8Array(message);
    if (bytes.length < 1) return;

    if (bytes.length > MAX_WS_FRAME_BYTES || (bytes[0] === MSG_CONTROL && bytes.length > MAX_WS_CONTROL_FRAME_BYTES)) {
      this.safeSend(ws, encodeControlFrame({ type: 'error', message: 'Frame exceeds maximum allowed size' }));
      this.safeClose(ws, 1009, 'Frame too large');
      return;
    }

    if (!this.consumeRateToken(ws)) {
      this.safeSend(ws, encodeControlFrame({ type: 'error', message: 'Rate limit exceeded' }));
      this.safeClose(ws, 4009, 'Rate limit exceeded');
      return;
    }

    this.scheduleIdleCleanup(false);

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

  private async handleControlMessage(ws: WebSocket, payload: Uint8Array, attachment: SocketAttachment): Promise<void> {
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

    const meta = this.auth.getRoomMeta();
    if (!meta) {
      this.safeSend(ws, encodeControlFrame({ type: 'error', message: 'Room not found' }));
      this.safeClose(ws, 1008, 'Room not found');
      return;
    }
    const controlToken = typeof control.token === 'string' ? control.token : undefined;
    const controlPassword = typeof control.password === 'string' ? control.password : undefined;
    const authResult = await this.auth.verifyControlAuth(meta, controlToken, controlPassword, attachment.clientKey ?? 'ws');

    if (!authResult.ok) {
      const latest = readAttachment(ws);
      const nextAttempts = (latest.failedAuthAttempts ?? 0) + 1;
      writeAttachment(ws, { ...latest, failedAuthAttempts: nextAttempts });
      this.safeSend(
        ws,
        encodeControlFrame({
          type: 'auth-error',
          message: authResult.locked ? 'Too many failed authentication attempts' : 'Invalid room password'
        })
      );
      if (authResult.locked || nextAttempts >= MAX_FAILED_WS_AUTH_ATTEMPTS) {
        this.safeClose(ws, 1008, 'Too many failed authentication attempts');
      }
      return;
    }
    const latestAttachment = readAttachment(ws);
    if (latestAttachment.authed) return;
    writeAttachment(ws, { ...latestAttachment, authed: true, role: authResult.role, failedAuthAttempts: 0 });
    this.sendAuthOk(ws, Boolean(meta.password_hash));
    this.sendSyncStep1(ws);
  }

  private handleLiveMessage(ws: WebSocket, frameType: number, bytes: Uint8Array, payload: Uint8Array, attachment: SocketAttachment): void {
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
    } catch {
      /* Ignore malformed presence frames. */
    }
  }

  private handleSyncMessage(ws: WebSocket, payload: Uint8Array): void {
    this.motionRelay.discard(ws);
    const doc = this.storage.ensureDocLoaded();
    // Canonical Step1 with an empty state vector. All other frames still
    // go through the regular decoder (including alternate encodings).
    const fullSync = payload.length === 3 && payload[0] === syncProtocol.messageYjsSyncStep1 && payload[1] === 1 && payload[2] === 0;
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

    const oldStructs = getPendingStructsUpdate(doc.store);
    const oldDeletions = getPendingDeleteSet(doc.store);
    const applied: Uint8Array[] = [];
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === ws) applied.push(update);
    };

    doc.on('update', onUpdate);
    try {
      syncProtocol.readSyncMessage(decoder, replyEncoder, doc, ws, error => {
        throw error;
      });
      // Yjs does not emit an update event for missing dependencies. Store
      // just that unresolved state in one row rather than logging resends.
      const pending =
        oldStructs !== getPendingStructsUpdate(doc.store) || oldDeletions !== getPendingDeleteSet(doc.store)
          ? encodePendingStoreUpdate(doc.store)
          : this.storage.durablePending;
      this.storage.persistSyncUpdates(doc, applied, pending, payload);
    } catch (error) {
      // The in-memory clocks may be ahead of SQL after a failed write.
      this.storage.discardLoadedDoc(doc);
      if (error instanceof RoomStorageQuotaError) {
        this.safeSend(ws, encodeControlFrame({ type: 'error', message: 'Room storage quota exceeded' }));
        this.safeClose(ws, 1009, 'Room storage quota exceeded');
        return;
      }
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
    if (applied.length) this.storage.scheduleCompaction();

    if (encoding.length(replyEncoder) > 0) {
      const reply = encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEncoder));
      if (burst) fullSyncReplyCache.set(doc, reply, Date.now());
      this.safeSend(ws, reply);
    }
  }

  private handleAwarenessMessage(ws: WebSocket, bytes: Uint8Array, payload: Uint8Array, attachment: SocketAttachment): void {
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

  private safeSend(ws: WebSocket, frame: Uint8Array): void {
    try {
      ws.send(frame);
    } catch {
      /* Closed socket. */
    }
  }

  private safeClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      /* Closed socket. */
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.motionRelay.discard(ws);
    const attachment = readAttachment(ws);
    if (Object.keys(attachment.clientClocks).length > 0) {
      this.broadcastAwarenessRemoval(ws, attachment.clientClocks);
    }
    if (this.ctx.getWebSockets().some(peer => peer !== ws)) return;
    this.lastFullSyncAt = -Infinity;
    this.storage.maybeCompactOnIdle();
    this.scheduleIdleCleanup(true);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}
