import { LIVE_BATCH, QUEUED_LIVE, unpackLiveBatch, isQueueableMotion } from './liveBatch';
import { MSG_LIVE, decodeMotion, encodeMotion, type Motion } from './livePresence';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import type {
  CollabConnectionStatus,
  CollabCursorPoint,
  DragPreview,
  CollabPeerProfile,
  CollabTransportMode,
  RemotePeerPresence
} from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import {
  applyRoleDiffToYDoc,
  getRoleYRoots,
  isYDocInitialized,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole,
  retainYjsDecorationIds,
  createRoleProjection
} from './roleYjsSchema';
import { createRoleUndoManager } from './roleUndo';
import { restoreCollabRoomCache, writeCollabRoomUpdate } from './roomCacheWriter';
import { deleteCollabRoomState, saveCollabRoomState } from './indexedDbStore';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_CONTROL = 2;

const REMOTE_ORIGIN = 'remote-sync';
const IDB_ORIGIN = 'idb-cache';
const PRESENCE_THROTTLE_MS = 33;
const IDB_SAVE_DEBOUNCE_MS = 450;
const IDB_RETRY_MAX_MS = 30_000;
// Leaving a room starts a final asynchronous save. A new session in the
// same tab can read the preceding snapshot before that save or retry commits.
const pendingRoomWrites = new Map<string, Set<Uint8Array>>();
const reloadKey = (roomId: string) => 'tw-collab-pending:' + roomId;

function readReloadUpdate(roomId: string) {
  try { return sessionStorage.getItem(reloadKey(roomId)); }
  catch { return null; }
}

async function restoreSessionState(roomId: string) {
  const pending = [...(pendingRoomWrites.get(roomId) ?? [])];
  const cached = await restoreCollabRoomCache(roomId);
  if (!pending.length) return cached;
  // Yjs updates are idempotent if a write completed during the read.
  return Y.mergeUpdates(cached ? [cached, ...pending] : pending);
}
const LOCAL_ROOM_META_PREFIX = 'tw-collab-local-meta:';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

type ControlMessage =
  | { type: 'auth'; token?: string; password?: string }
  | { type: 'live-batch-ready' }
  | { type: 'auth-ok'; live?: number; liveBatch?: boolean; hasPassword: boolean }
  | { type: 'auth-required' }
  | { type: 'auth-error'; message: string }
  | { type: 'error'; message: string };

function encodePrefixedFrame(type: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(payload.length + 1);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

function encodeControlFrame(message: ControlMessage): Uint8Array {
  return encodePrefixedFrame(MSG_CONTROL, textEncoder.encode(JSON.stringify(message)));
}

function decodeControlFrame(payload: Uint8Array): ControlMessage | null {
  try {
    const parsed = JSON.parse(textDecoder.decode(payload)) as Partial<ControlMessage>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return null;
    return parsed as ControlMessage;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function generateLocalRoomId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function getCollabApiBase(): string {
  const configured = import.meta.env.VITE_COLLAB_API_BASE || import.meta.env.VITE_COLOR_BLOCK_API_BASE;
  return (configured?.trim() || '/api').replace(/\/+$/, '');
}

function toWebSocketUrl(httpBase: string, path: string): string {
  const origin = globalThis.location?.origin ?? 'http://localhost:5173';
  const url = new URL(`${httpBase}${path}`, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export interface CreateRemoteRoomResult {
  roomId: string;
  hasPassword: boolean;
  authToken?: string;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createCollabRoomOnServer(
  initialRole: RoleDocument,
  options: { password?: string; transportMode: CollabTransportMode }
): Promise<CreateRemoteRoomResult> {
  const seedDoc = new Y.Doc();
  replaceYDocFromRole(seedDoc, initialRole, 'init');
  const initialState = Y.encodeStateAsUpdate(seedDoc);
  seedDoc.destroy();

  const password = options.password?.trim() || undefined;

  if (options.transportMode === 'local') {
    const roomId = generateLocalRoomId();
    const passwordHash = password ? await sha256Hex(`${roomId}:${password}`) : null;
    // Do not advertise a room that cannot load its initial document.
    if (!await saveCollabRoomState(roomId, initialState)) throw new Error('Cannot save local room data');
    try {
      localStorage.setItem(
        `${LOCAL_ROOM_META_PREFIX}${roomId}`,
        JSON.stringify({ hasPassword: Boolean(passwordHash), passwordHash })
      );
    } catch {
      await deleteCollabRoomState(roomId);
      throw new Error('Cannot store local room access settings');
    }
    return { roomId, hasPassword: Boolean(passwordHash) };
  }

  const base = getCollabApiBase();
  const response = await fetch(`${base}/collab/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      ...(password ? { password } : {}),
      initialStateBase64: bytesToBase64(initialState)
    })
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error || `Failed to create room (${response.status})`);
  }
  const data = (await response.json()) as { roomId: string; hasPassword: boolean; authToken: string };
  await saveCollabRoomState(data.roomId, initialState);
  return data;
}

function localAccess(roomId: string): { hasPassword: boolean; passwordHash: string | null } | null {
  try {
    const raw = localStorage.getItem(LOCAL_ROOM_META_PREFIX + roomId);
    if (!raw) return null;
    const meta = JSON.parse(raw);
    if (meta.hasPassword === false && meta.passwordHash === null) return meta;
    if (meta.hasPassword === true && typeof meta.passwordHash === 'string' && meta.passwordHash) return meta;
  } catch {
    // Missing or unreadable metadata must never grant access to a cached document.
  }
  return null;
}

export async function verifyLocalRoomPassword(roomId: string, password: string): Promise<boolean> {
  const meta = localAccess(roomId);
  if (!meta) return false;
  if (!meta.hasPassword) return true;
  return await sha256Hex(roomId + ':' + password.trim()) === meta.passwordHash;
}

export async function authenticateRemoteRoom(roomId: string, password: string): Promise<string | null> {
  const base = getCollabApiBase();
  const response = await fetch(`${base}/collab/rooms/${encodeURIComponent(roomId)}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ password })
  });
  if (!response.ok) return null;
  const data = (await response.json()) as { authToken?: string };
  return data.authToken ?? null;
}

type RemoteRoomInfoResult =
  | { status: 'ok'; hasPassword: boolean }
  | { status: 'invalid'; message: string }
  | { status: 'not-found'; message: string }
  | { status: 'unreachable' };

async function fetchRemoteRoomInfo(roomId: string): Promise<RemoteRoomInfoResult> {
  const base = getCollabApiBase();
  try {
    const response = await fetch(`${base}/collab/rooms/${encodeURIComponent(roomId)}/info`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (response.status === 400) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      return { status: 'invalid', message: body?.error || 'Invalid room ID' };
    }
    if (!response.ok) {
      return { status: 'unreachable' };
    }
    const data = (await response.json()) as { exists?: boolean; hasPassword?: boolean };
    if (!data.exists) {
      return { status: 'not-found', message: 'Room not found' };
    }
    return { status: 'ok', hasPassword: Boolean(data.hasPassword) };
  } catch {
    return { status: 'unreachable' };
  }
}

interface CollabTransport {
  bufferedAmount?(): number;
  send(frame: Uint8Array): void;
  submitAuth(auth: { token?: string; password?: string }): void;
  destroy(): void;
}

export interface CollabSessionCallbacks {
  onStatusChange(status: CollabConnectionStatus, errorMessage?: string | null, hasPassword?: boolean): void;
  onRemoteRoleChange(role: RoleDocument, replaced?: boolean): void;
  onMotion?(peers: RemotePeerPresence[], dragging: boolean): void;
  onPeersChange(peers: RemotePeerPresence[]): void;
}

export interface CollabSessionConfig {
  roomId: string;
  transportMode: CollabTransportMode;
  profile: CollabPeerProfile;
  authToken?: string;
  password?: string;
  fallbackRole?: RoleDocument;
  callbacks: CollabSessionCallbacks;
}

type LocalDragPreview = DragPreview & { inspector?: true };

interface AwarenessUserState {
  live?: number;
  name?: string;
  color?: string;
  selectedIds?: string[];
  cursor?: CollabCursorPoint | null;
  dragPreview?: DragPreview | null;
}

function validPreview(value: DragPreview | null | undefined): value is DragPreview {
  return !!value && !value.transform && typeof value.dragId === 'string' && Number.isFinite(value.dx) && Number.isFinite(value.dy)
    && Array.isArray(value.items) && value.items.length > 0
    && value.items.every(item => item && typeof item.id === 'string'
      && Number.isFinite(item.x) && Number.isFinite(item.y));
}

export class CollabSessionEngine {
  readonly roomId: string;
  readonly transportMode: CollabTransportMode;
  readonly doc: Y.Doc;
  private readonly readRole: () => RoleDocument;
  private activeMeta: Y.Map<unknown>;
  readonly awareness: awarenessProtocol.Awareness;
  readonly undoManager: Y.UndoManager;

  private callbacks: CollabSessionCallbacks;
  private transport: CollabTransport | null = null;
  private profile: CollabPeerProfile;
  private selectedIds: string[] = [];
  private cursor: CollabCursorPoint | null = null;
  private dragPreview: LocalDragPreview | null = null;
  private pendingDrag?: LocalDragPreview;
  private supportsLive = false;
  private supportsLiveBatch = false;
  private batchMotion: { dragging: boolean } | null = null;
  private live = false;
  private sequence = 0;
  private congested = false;
  private motions = new Map<number, Motion>();
  private peers: RemotePeerPresence[] = [];
  private dragOrder = 0;
  private remoteDrags = new Map<number, { preview: DragPreview; order: number }>();
  private pendingDragCursor: CollabCursorPoint | null | undefined;
  private pendingCursor: CollabCursorPoint | null | undefined = undefined;
  private lastPresenceSend = -Infinity;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private idbUpdates: Uint8Array[] = [];
  private idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
  private idbSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private suspended = false;
  private synced = false;
  private authed = false;
  private cacheRestored = false;
  private accessGranted = false;

  committedRole(): RoleDocument {
    return this.readRole();
  }

  retainDecorationIds(snapshot: RoleDocument, ids: readonly string[]): string[] {
    return retainYjsDecorationIds(this.doc, snapshot, ids);
  }

  canEdit(): boolean {
    return this.accessGranted && !this.destroyed && !this.suspended && isYDocInitialized(this.doc);
  }
  private hasPassword = false;
  private authToken?: string;
  private password?: string;

  constructor(config: CollabSessionConfig) {
    this.roomId = config.roomId;
    this.transportMode = config.transportMode;
    this.supportsLive = this.live = config.transportMode === 'local';
    this.callbacks = config.callbacks;
    this.profile = { ...config.profile };
    this.authToken = config.authToken;
    this.password = config.password;

    this.doc = new Y.Doc();
    this.activeMeta = getRoleYRoots(this.doc).meta;
    this.readRole = createRoleProjection(this.doc);
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.undoManager = createRoleUndoManager(this.doc);

    this.doc.on('update', this.handleDocUpdate);
    this.awareness.on('update', this.handleAwarenessUpdate);
    this.awareness.on('change', this.handleAwarenessChange);

    this.publishLocalAwareness();
    void this.bootstrap(config.fallbackRole);
  }

  private async bootstrap(fallbackRole?: RoleDocument): Promise<void> {

    if (this.transportMode === 'websocket' && !this.authToken) {
      const info = await fetchRemoteRoomInfo(this.roomId);
      if (this.destroyed) return;
      if (info.status === 'invalid' || info.status === 'not-found') {
        this.callbacks.onStatusChange('error', info.message, false);
        return;
      }
      if (info.status === 'ok') {
        this.hasPassword = info.hasPassword;
      }
    }

    if (this.transportMode === 'websocket') {
      this.startWebSocketTransport();
      return;
    }

    const meta = localAccess(this.roomId);
    if (!meta) {
      this.callbacks.onStatusChange('error', 'Local room not found', false);
      return;
    }
    this.hasPassword = meta.hasPassword;
    if (this.hasPassword) {
      const ok = this.password ? await verifyLocalRoomPassword(this.roomId, this.password) : false;
      if (this.destroyed) return;
      if (!ok) {
        this.authed = false;
        this.callbacks.onStatusChange(
          'auth-required',
          this.password ? 'Invalid room password' : null,
          true
        );
        return;
      }
    }

    await this.unlockLocal(fallbackRole);
  }

  private async unlockLocal(fallbackRole?: RoleDocument): Promise<boolean> {
    try {
      const cached = await restoreSessionState(this.roomId);
      if (this.destroyed) return false;
      this.grantAccess(cached);
    } catch {
      if (!this.destroyed) this.callbacks.onStatusChange('error', 'Cannot restore local room data', this.hasPassword);
      return false;
    }
    if (!isYDocInitialized(this.doc) && fallbackRole) replaceYDocFromRole(this.doc, fallbackRole, 'init');
    this.connectBroadcastChannel();
    return true;
  }

  private grantAccess(cached: Uint8Array | null): void {
    if (cached?.length) Y.applyUpdate(this.doc, cached, IDB_ORIGIN);
    const checkpoint = readReloadUpdate(this.roomId);
    if (checkpoint) {
      const update = fromBase64(checkpoint);
      Y.applyUpdate(this.doc, update, IDB_ORIGIN);
      void writeCollabRoomUpdate(this.roomId, update).then(saved => {
        if (saved && readReloadUpdate(this.roomId) === checkpoint) {
          sessionStorage.removeItem(reloadKey(this.roomId));
        }
      }).catch(() => { /* Keep the checkpoint for the next reload. */ });
    }
    this.cacheRestored = true;
    this.authed = true;
    this.accessGranted = true;
    if (isYDocInitialized(this.doc)) this.callbacks.onRemoteRoleChange(this.readRole());
  }

  private connectBroadcastChannel(): void {
    this.supportsLive = true;
    this.live = [...this.awareness.getStates()].every(([id, state]) =>
      id === this.doc.clientID || state.live === 1);
    // Page-cache suspension clears advertised capabilities. Restore them
    // before the new channel sends its initial presence handshake.
    this.publishLocalAwareness();
    if (typeof BroadcastChannel === 'undefined') {
      this.synced = true;
      this.callbacks.onStatusChange('connected', null, this.hasPassword);
      return;
    }

    const channel = new BroadcastChannel(`tw-collab:${this.roomId}`);
    channel.onmessage = (event: MessageEvent) => {
      if (this.destroyed || !this.authed) return;
      const data = event.data;
      if (data instanceof Uint8Array) {
        this.handleIncomingFrame(data);
      } else if (data instanceof ArrayBuffer) {
        this.handleIncomingFrame(new Uint8Array(data));
      }
    };

    this.transport = {
      send: (frame) => {
        if (!this.destroyed) channel.postMessage(frame);
      },
      submitAuth: () => undefined,
      destroy: () => {
        channel.close();
      }
    };

    this.synced = true;
    this.callbacks.onStatusChange('connected', null, this.hasPassword);
    this.sendSyncStep1();
    this.broadcastLocalAwareness();
  }

  private startWebSocketTransport(): void {
    let ws: WebSocket | null = null;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closedByUser = false;

    const connect = () => {
      if (this.destroyed || closedByUser) return;
      this.callbacks.onStatusChange(
        reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
        null,
        this.hasPassword
      );
      const url = toWebSocketUrl(getCollabApiBase(), `/collab/rooms/${encodeURIComponent(this.roomId)}/ws`);
      ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        if (this.destroyed) {
          ws?.close();
          return;
        }
        if (this.authToken || this.password) {
          ws?.send(encodeControlFrame({
            type: 'auth',
            ...(this.authToken ? { token: this.authToken } : {}),
            ...(this.password ? { password: this.password } : {})
          }));
        }
      };

      const socket = ws;
      // Keep sync packets behind the authenticated cache restore, in wire order.
      let incoming = Promise.resolve();
      ws.onmessage = (event: MessageEvent) => {
        if (this.destroyed) return;
        const bytes = event.data instanceof ArrayBuffer
          ? new Uint8Array(event.data)
          : typeof event.data === 'string'
            ? textEncoder.encode(event.data)
            : null;
        if (!bytes) return;
        incoming = incoming.then(async () => {
          if (this.destroyed || socket !== ws) return;
          if (bytes[0] === MSG_CONTROL && decodeControlFrame(bytes.subarray(1))?.type === 'auth-ok') {
            // Public rooms can acknowledge both the initial upgrade and the
            // creator token. Restore and request the full state once per socket.
            if (this.authed) return;
            try {
              const cached = this.cacheRestored ? null : await restoreSessionState(this.roomId);
              if (this.destroyed || socket !== ws) return;
              this.grantAccess(cached);
            } catch {
              if (this.destroyed || socket !== ws) return;
              // A new connection cannot repair a damaged local journal.
              closedByUser = true;
              ws = null;
              socket.close();
              this.callbacks.onStatusChange('error', 'Cannot restore local room data', this.hasPassword);
              return;
            }
          }
          this.handleIncomingFrame(bytes);
          if (this.synced) reconnectAttempt = 0;
        }).catch(() => socket.close());
      };

      ws.onclose = () => {
        if (socket !== ws) return;
        ws = null;
        this.authed = false;
        this.synced = false;
        if (this.destroyed || closedByUser) return;
        this.resetPresence();
        this.publishLocalAwareness();
        reconnectAttempt += 1;
        const delay = Math.min(15_000, 1000 * 2 ** Math.min(4, reconnectAttempt - 1));
        this.callbacks.onStatusChange('reconnecting', null, this.hasPassword);
        reconnectTimer = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        // onclose will trigger reconnect with backoff
      };
    };

    this.transport = {
      send: (frame) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(frame);
        }
      },
      bufferedAmount: () => ws?.bufferedAmount ?? 0,
      submitAuth: (auth) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(encodeControlFrame({ type: 'auth', ...auth }));
        }
      },
      destroy: () => {
        closedByUser = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        ws?.close();
        ws = null;
      }
    };

    connect();
  }

  async submitPassword(password: string): Promise<boolean> {
    this.password = password;
    if (this.transportMode === 'local') {
      const ok = await verifyLocalRoomPassword(this.roomId, password);
      if (this.destroyed) return false;
      if (!ok) {
        this.callbacks.onStatusChange('auth-required', 'Invalid room password', true);
        return false;
      }
      return this.unlockLocal();
    }

    const token = await authenticateRemoteRoom(this.roomId, password);
    if (this.destroyed) return false;
    if (!token) {
      this.callbacks.onStatusChange('auth-required', 'Invalid room password', true);
      return false;
    }
    this.authToken = token;
    this.password = undefined;
    this.transport?.submitAuth({ token });
    return true;
  }

  private handleIncomingFrame(bytes: Uint8Array): void {
    if (bytes.length < 1) return;
    const frameType = bytes[0];
    const payload = bytes.subarray(1);

    if (frameType === MSG_CONTROL) {
      const control = decodeControlFrame(payload);
      if (!control) return;
      if (this.transportMode !== 'websocket') return;
      if (control.type === 'auth-required') {
        if (this.authToken || this.password) return;
        this.accessGranted = false;
        this.authed = false;
        this.hasPassword = true;
        this.callbacks.onStatusChange('auth-required', null, true);
      } else if (control.type === 'auth-error') {
        this.accessGranted = false;
        this.authed = false;
        this.hasPassword = true;
        this.authToken = undefined;
        this.password = undefined;
        this.callbacks.onStatusChange('auth-required', control.message, true);
      } else if (control.type === 'auth-ok') {
        this.authed = true;
        this.supportsLive = this.live = control.live === 1;
        this.supportsLiveBatch = control.liveBatch === true;
        if (this.supportsLiveBatch) this.transport?.send(encodeControlFrame({ type: 'live-batch-ready' }));
        this.hasPassword = control.hasPassword;
        this.sendSyncStep1();
        this.publishLocalAwareness();
      } else if (control.type === 'error') {
        this.callbacks.onStatusChange('error', control.message, this.hasPassword);
      }
      return;
    }

    if (!this.authed) return;

    if (frameType === MSG_SYNC) {
      const decoder = decoding.createDecoder(payload);
      const replyEncoder = encoding.createEncoder();
      const message = syncProtocol.readSyncMessage(decoder, replyEncoder, this.doc, REMOTE_ORIGIN,
        error => { throw error; });
      if (encoding.length(replyEncoder) > 0) {
        this.transport?.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEncoder)));
      }
      // Authentication does not mean the initial document has arrived yet.
      if (!this.synced && message === syncProtocol.messageYjsSyncStep2) {
        if (!isYDocInitialized(this.doc)) {
          this.callbacks.onStatusChange('error', 'Room has no initial document', this.hasPassword);
          return;
        }
        this.synced = true;
        this.callbacks.onStatusChange('connected', null, this.hasPassword);
      }
      return;
    }

    if (frameType === LIVE_BATCH && this.supportsLiveBatch) {
      const frames = unpackLiveBatch(payload);
      if (!frames.length) return;
      const previous = this.peers;
      const combined = { dragging: false };
      this.batchMotion = combined;
      try {
        for (const frame of frames) this.handleIncomingFrame(frame);
      } finally {
        this.batchMotion = null;
      }
      if (this.peers !== previous) this.callbacks.onMotion?.(this.peers, combined.dragging);
      return;
    }

    if (frameType === MSG_LIVE && this.supportsLive) {
      const motion = decodeMotion(payload, this.motions);
      if (!motion) return;
      const state = this.awareness.getStates().get(motion.client);
      if (state?.live !== 1 || 'cursor' in state) return;
      const index = this.peers.findIndex(peer => peer.clientId === motion.client);
      if (index < 0) return;
      this.motions.set(motion.client, motion);
      const peer = this.peers[index];
      const { cursor, dragPreview } = motion;
      this.peers = this.peers.slice();
      const prev = peer.dragPreview;
      const unchanged = prev && dragPreview && prev.dragId === dragPreview.dragId
        && !dragPreview.transform && prev.dx === dragPreview.dx && prev.dy === dragPreview.dy;
      const dragOrder = unchanged ? peer.dragOrder : dragPreview ? ++this.dragOrder : undefined;
      this.peers[index] = { ...peer, cursor, dragPreview, dragOrder };
      if (!this.callbacks.onMotion || !!peer.cursor !== !!cursor || peer.dragPreview?.dragId !== dragPreview?.dragId) {
        this.callbacks.onPeersChange(this.peers);
      } else {
        const dragging = !!dragPreview && !unchanged;
        if (this.batchMotion) this.batchMotion.dragging ||= dragging;
        else this.callbacks.onMotion(this.peers, dragging);
      }
      return;
    }
    if (frameType === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, payload, REMOTE_ORIGIN);
    }
  }

  private sendSyncStep1(): void {
    const enc = encoding.createEncoder();
    syncProtocol.writeSyncStep1(enc, this.doc);
    this.transport?.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc)));
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (this.destroyed) return;
    const meta = getRoleYRoots(this.doc).meta;
    const replaced = this.activeMeta !== meta;
    this.activeMeta = meta;
    if (this.cacheRestored && origin !== IDB_ORIGIN && typeof indexedDB !== 'undefined') {
      this.idbUpdates.push(update);
      this.scheduleIndexedDbSave();
    }

    if (origin !== REMOTE_ORIGIN && origin !== IDB_ORIGIN && this.authed) {
      const enc = encoding.createEncoder();
      syncProtocol.writeUpdate(enc, update);
      this.transport?.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc)));
    }

    if (origin === REMOTE_ORIGIN || origin === this.undoManager) {
      if (isYDocInitialized(this.doc)) {
        this.callbacks.onRemoteRoleChange(this.readRole(), replaced);
      }
    }
  };

  private handleAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown
  ): void => {
    if (this.destroyed || !this.authed) return;
    if (origin === REMOTE_ORIGIN) return;
    const changedClients = [...changes.added, ...changes.updated, ...changes.removed];
    if (!changedClients.length) return;
    const encoded = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients);
    this.transport?.send(encodePrefixedFrame(MSG_AWARENESS, encoded));
  };

  private handleAwarenessChange = ({ added, updated, removed }: {
    added: number[]; updated: number[]; removed: number[];
  }): void => {
    if (this.destroyed) return;
    const states = this.awareness.getStates();
    if ([...added, ...updated, ...removed].every(id => id === this.doc.clientID)) return;
    const live = this.supportsLive && [...states].every(([id, state]) => id === this.doc.clientID || state.live === 1);
    if (live !== this.live && this.authed) {
      this.live = live;
      if (!live) this.clearLocalPreview(true, false);
      this.publishLocalAwareness();
      if (live) this.sendMotion(true);
    }
    for (const id of removed) {
      this.remoteDrags.delete(id);
      this.motions.delete(id);
    }
    for (const id of [...added, ...updated]) {
      if (id === this.doc.clientID) continue;
      const state = states.get(id);
      if (state?.live === 1 && !('cursor' in state)) continue;
      this.motions.delete(id);
      const next = state?.dragPreview;
      const prev = this.remoteDrags.get(id)?.preview;
      if (!validPreview(next)) this.remoteDrags.delete(id);
      else if (!prev || prev.dragId !== next.dragId || prev.dx !== next.dx || prev.dy !== next.dy) {
        this.remoteDrags.set(id, { preview: next, order: ++this.dragOrder });
      }
    }
    // Awareness retains clocks for removed clients. On reconnect it emits
    // "updated" instead of "added", so compare against visible membership.
    const returning = [...added, ...updated].some(id => id !== this.doc.clientID
      && states.has(id) && !this.peers.some(peer => peer.clientId === id));
    const peers: RemotePeerPresence[] = [];
    this.awareness.getStates().forEach((rawState, clientId) => {
      if (clientId === this.doc.clientID) return;
      const state = rawState as AwarenessUserState | null;
      if (!state || typeof state.name !== 'string') return;
      const current = this.peers.find(peer => peer.clientId === clientId);
      const motion = this.motions.get(clientId);
      peers.push({
        clientId,
        name: state.name,
        dragPreview: motion ? motion.dragPreview : this.remoteDrags.get(clientId)?.preview,
        dragOrder: motion ? current?.dragOrder : this.remoteDrags.get(clientId)?.order,
        color: typeof state.color === 'string' ? state.color : '#38bdf8',
        selectedIds: Array.isArray(state.selectedIds)
          ? state.selectedIds.filter((id): id is string => typeof id === 'string')
          : [],
        cursor: motion ? motion.cursor : state.cursor && typeof state.cursor.x === 'number' && typeof state.cursor.y === 'number'
          ? state.cursor
          : null
      });
    });
    peers.sort((a, b) => a.clientId - b.clientId);
    this.peers = peers;
    this.callbacks.onPeersChange(peers);
    if (returning && this.authed) {
      // A resumed local tab may remember our clock but have discarded our
      // state. Advance the clock so it accepts this presence as new.
      if (this.transportMode === 'local') this.publishLocalAwareness();
      else this.broadcastLocalAwareness();
      if (this.live && (this.cursor || this.dragPreview)) this.sendMotion(true);
    }
  };

  private publishLocalAwareness(): void {
    this.awareness.setLocalState({
      name: this.profile.name,
      color: this.profile.color,
      selectedIds: this.selectedIds,
      live: this.supportsLive ? 1 : undefined,
      ...(this.live ? {} : { cursor: this.cursor, dragPreview: this.dragPreview?.inspector ? null : this.dragPreview })
    } satisfies AwarenessUserState);
  }

  private broadcastLocalAwareness(): void {
    if (!this.authed) return;
    const encoded = awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]);
    this.transport?.send(encodePrefixedFrame(MSG_AWARENESS, encoded));
  }

  private flushIndexedDbUpdates(): void {
    if (!this.idbUpdates.length) return;
    const updates = this.idbUpdates;
    this.idbUpdates = [];
    const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
    const pending = pendingRoomWrites.get(this.roomId) ?? new Set<Uint8Array>();
    pendingRoomWrites.set(this.roomId, pending);
    pending.add(update);
    void this.persistUpdate(update).finally(() => {
      pending.delete(update);
      if (!pending.size) pendingRoomWrites.delete(this.roomId);
    });
  }

  private async persistUpdate(update: Uint8Array): Promise<void> {
    // A write can finish after leaving the room. Retry the captured bytes
    // once without reading the destroyed document or waiting for a new edit.
    const save = () => writeCollabRoomUpdate(this.roomId, update).catch(() => false);
    if (await save()) {
      this.idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
      return;
    }
    if (!this.destroyed) await new Promise(resolve => setTimeout(resolve, IDB_SAVE_DEBOUNCE_MS));
    if (await save()) {
      this.idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
      return;
    }
    if (this.destroyed) return;
    this.idbUpdates.unshift(update);
    // An idle editor will not otherwise schedule another attempt. Back off
    // on persistent failures so disabled or full storage cannot spin.
    this.idbRetryDelayMs = Math.min(this.idbRetryDelayMs * 2, IDB_RETRY_MAX_MS);
    this.scheduleIndexedDbSave(this.idbRetryDelayMs);
  }

  private scheduleIndexedDbSave(delayMs = IDB_SAVE_DEBOUNCE_MS): void {
    if (this.idbSaveTimer) return;
    this.idbSaveTimer = setTimeout(() => {
      this.idbSaveTimer = null;
      if (!this.destroyed) this.flushIndexedDbUpdates();
    }, delayMs);
  }

  isSynced(): boolean {
    return this.synced && this.authed && !this.destroyed;
  }

  applyLocalDiff(before: RoleDocument, after: RoleDocument): boolean {
    if (!this.canEdit()) return false;
    const mutated = applyRoleDiffToYDoc(this.doc, before, after, LOCAL_YJS_ORIGIN);
    if (mutated) {
      this.undoManager.stopCapturing();
    }
    return mutated;
  }

  replaceFromRole(role: RoleDocument): void {
    if (!this.canEdit()) return;
    replaceYDocFromRole(this.doc, role, LOCAL_YJS_ORIGIN);
    this.undoManager.stopCapturing();
  }

  undo(): boolean {
    if (!this.undoManager.canUndo()) return false;
    this.undoManager.undo();
    return true;
  }

  redo(): boolean {
    if (!this.undoManager.canRedo()) return false;
    this.undoManager.redo();
    return true;
  }

  setLocalProfile(profile: CollabPeerProfile): void {
    this.profile = { ...profile };
    this.publishLocalAwareness();
  }

  setLocalSelection(selectedIds: readonly string[]): void {
    if (
      selectedIds.length === this.selectedIds.length &&
      selectedIds.every((id, idx) => id === this.selectedIds[idx])
    ) {
      return;
    }
    this.selectedIds = [...selectedIds];
    this.publishLocalAwareness();
  }

  setLocalCursor(point: CollabCursorPoint | null): void {
    if (!this.authed || this.destroyed) return;
    this.pendingCursor = point;
    this.pendingDragCursor = undefined;
    this.schedulePresence();
  }

  setLocalTransformPreview(preview: DragPreview | null): void {
    if (preview) {
      if (this.live) this.queueLocalPreview({ ...preview, inspector: true });
    } else {
      this.clearLocalPreview(true);
    }
  }

  setLocalDragPreview(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void {
    if (preview) this.queueLocalPreview(preview, cursor);
    else this.clearLocalPreview(false);
  }

  private queueLocalPreview(preview: LocalDragPreview, cursor?: CollabCursorPoint | null): void {
    if (this.destroyed || !this.authed) return;
    this.pendingDrag = preview;
    this.pendingDragCursor = cursor;
    if (cursor !== undefined) {
      if (this.presenceTimer) clearTimeout(this.presenceTimer);
      this.presenceTimer = null;
      const continuing = this.dragPreview?.dragId === preview.dragId;
      if (continuing && performance.now() - this.lastPresenceSend < PRESENCE_THROTTLE_MS) {
        // Send from a fresh animation frame when it reaches the deadline.
        // This timer flushes the final sample when the pointer stops.
        this.armPresenceTimer();
        return;
      }
    }
    this.schedulePresence();
  }

  private clearLocalPreview(inspector: boolean, broadcast = true): void {
    if (this.destroyed) return;
    if (this.pendingDrag && Boolean(this.pendingDrag.inspector) === inspector) {
      this.pendingDrag = undefined;
      this.pendingDragCursor = undefined;
    }
    if (!this.dragPreview || Boolean(this.dragPreview.inspector) !== inspector) return;
    this.dragPreview = null;
    if (broadcast && this.authed) this.sendMotion(false);
  }

  private sendMotion(start: boolean, replaceable = false): void {
    if (!this.live) return this.publishLocalAwareness();
    const frame = encodeMotion(this.doc.clientID, {
      sequence: ++this.sequence, cursor: this.cursor, dragPreview: this.dragPreview
    }, start);
    if (this.supportsLiveBatch && replaceable && !this.dragPreview?.transform && isQueueableMotion(frame)) frame[0] = QUEUED_LIVE;
    this.transport?.send(frame);
  }

  private schedulePresence(): void {
    if (this.presenceTimer || this.destroyed) return;
    const cursor = this.pendingDragCursor === undefined ? this.pendingCursor : this.pendingDragCursor;
    const drag = this.pendingDrag;
    if (cursor === undefined && !drag) return;
    const start = !!drag && drag.dragId !== this.dragPreview?.dragId;
    const queued = this.transport?.bufferedAmount?.() ?? 0;
    this.congested = this.congested ? queued >= 16384 : queued > 65536;
    // Changing the inspector stream's encoding can require a new origin list mid-gesture.
    const replacesInspector = drag?.inspector && this.dragPreview?.inspector;
    if (this.congested && (!start || replacesInspector)) return this.armPresenceTimer();
    this.pendingCursor = undefined;
    this.pendingDragCursor = undefined;
    this.pendingDrag = undefined;
    const moved = cursor !== undefined && (cursor?.x !== this.cursor?.x || cursor?.y !== this.cursor?.y);
    if (!drag && !moved) return;
    const visibilityChanged = cursor !== undefined && Boolean(cursor) !== Boolean(this.cursor);
    if (cursor !== undefined) this.cursor = cursor;
    if (drag) this.dragPreview = drag;
    this.lastPresenceSend = performance.now();
    this.sendMotion(start, !start && !visibilityChanged);
    this.armPresenceTimer();
  }

  private armPresenceTimer(): void {
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this.schedulePresence();
    }, PRESENCE_THROTTLE_MS);
  }

  checkpointForReload(): void {
    const updates = [...(pendingRoomWrites.get(this.roomId) ?? []), ...this.idbUpdates];
    if (!updates.length) return;
    try {
      const prior = readReloadUpdate(this.roomId);
      if (prior) updates.push(fromBase64(prior));
      sessionStorage.setItem(reloadKey(this.roomId), bytesToBase64(Y.mergeUpdates(updates)));
    } catch {
      // Storage may be unavailable or full. Still attempt the normal IDB flush.
    }
  }

  suspendForPageCache(): void {
    if (this.destroyed || this.suspended || !this.transport) return;
    this.suspended = true;
    if (this.authed) this.awareness.setLocalState(null);
    this.authed = this.synced = false;
    this.transport.destroy();
    this.transport = null;
    this.flushIndexedDbUpdates();
    this.resetPresence();
  }

  private resetPresence(): void {
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
    this.pendingDrag = undefined;
    this.pendingCursor = this.pendingDragCursor = undefined;
    this.cursor = this.dragPreview = null;
    this.supportsLive = this.live = this.congested = this.supportsLiveBatch = false;
    const peers = [...this.awareness.getStates().keys()].filter(id => id !== this.doc.clientID);
    awarenessProtocol.removeAwarenessStates(this.awareness, peers, REMOTE_ORIGIN);
  }

  resumeFromPageCache(): void {
    if (this.destroyed || !this.suspended) return;
    this.suspended = false;
    this.publishLocalAwareness();
    if (this.transportMode === 'websocket') this.startWebSocketTransport();
    else void this.unlockLocal();
  }

  destroy(): void {
    if (this.destroyed) return;
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    if (this.idbSaveTimer) clearTimeout(this.idbSaveTimer);
    if (this.authed) {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'leave');
    }
    this.destroyed = true;
    this.flushIndexedDbUpdates();
    this.transport?.destroy();
    this.transport = null;
    this.doc.off('update', this.handleDocUpdate);
    this.awareness.off('update', this.handleAwarenessUpdate);
    this.awareness.off('change', this.handleAwarenessChange);
    this.undoManager.destroy();
    this.awareness.destroy();
    this.doc.destroy();
  }
}
