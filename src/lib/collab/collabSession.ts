import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import type {
  CollabConnectionStatus,
  CollabCursorPoint,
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
  yDocToRoleDocument
} from './roleYjsSchema';
import { loadCollabRoomState, saveCollabRoomState } from './indexedDbStore';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_CONTROL = 2;

const REMOTE_ORIGIN = 'remote-sync';
const IDB_ORIGIN = 'idb-cache';
const CURSOR_THROTTLE_MS = 50;
const IDB_SAVE_DEBOUNCE_MS = 450;
const LOCAL_ROOM_META_PREFIX = 'tw-collab-local-meta:';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

type ControlMessage =
  | { type: 'auth'; token?: string; password?: string }
  | { type: 'auth-ok'; hasPassword: boolean }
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
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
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
    try {
      localStorage.setItem(
        `${LOCAL_ROOM_META_PREFIX}${roomId}`,
        JSON.stringify({ hasPassword: Boolean(passwordHash), passwordHash })
      );
    } catch {
      // Ignore storage quota issues.
    }
    await saveCollabRoomState(roomId, initialState);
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

export async function verifyLocalRoomPassword(roomId: string, password: string): Promise<boolean> {
  try {
    const raw = localStorage.getItem(`${LOCAL_ROOM_META_PREFIX}${roomId}`);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as { hasPassword?: boolean; passwordHash?: string | null };
    if (!parsed.hasPassword || !parsed.passwordHash) return true;
    const candidate = await sha256Hex(`${roomId}:${password.trim()}`);
    return candidate === parsed.passwordHash;
  } catch {
    return true;
  }
}

export function getLocalRoomHasPassword(roomId: string): boolean {
  try {
    const raw = localStorage.getItem(`${LOCAL_ROOM_META_PREFIX}${roomId}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { hasPassword?: boolean };
    return Boolean(parsed.hasPassword);
  } catch {
    return false;
  }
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
  send(frame: Uint8Array): void;
  submitAuth(auth: { token?: string; password?: string }): void;
  destroy(): void;
}

export interface CollabSessionCallbacks {
  onStatusChange(status: CollabConnectionStatus, errorMessage?: string | null, hasPassword?: boolean): void;
  onRemoteRoleChange(role: RoleDocument): void;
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

interface AwarenessUserState {
  name?: string;
  color?: string;
  selectedIds?: string[];
  cursor?: CollabCursorPoint | null;
}

export class CollabSessionEngine {
  readonly roomId: string;
  readonly transportMode: CollabTransportMode;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly undoManager: Y.UndoManager;

  private callbacks: CollabSessionCallbacks;
  private transport: CollabTransport | null = null;
  private profile: CollabPeerProfile;
  private selectedIds: string[] = [];
  private cursor: CollabCursorPoint | null = null;
  private pendingCursor: CollabCursorPoint | null | undefined = undefined;
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private idbSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private synced = false;
  private authed = false;
  private hasPassword = false;
  private authToken?: string;
  private password?: string;

  constructor(config: CollabSessionConfig) {
    this.roomId = config.roomId;
    this.transportMode = config.transportMode;
    this.callbacks = config.callbacks;
    this.profile = { ...config.profile };
    this.authToken = config.authToken;
    this.password = config.password;

    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    const roots = getRoleYRoots(this.doc);
    this.undoManager = new Y.UndoManager([roots.meta, roots.decorations, roots.groups], {
      trackedOrigins: new Set([LOCAL_YJS_ORIGIN]),
      captureTimeout: 0
    });

    this.doc.on('update', this.handleDocUpdate);
    this.awareness.on('update', this.handleAwarenessUpdate);
    this.awareness.on('change', this.handleAwarenessChange);

    this.publishLocalAwareness();
    void this.bootstrap(config.fallbackRole);
  }

  private async bootstrap(fallbackRole?: RoleDocument): Promise<void> {
    let skipCachePreviewForPassword = false;
    if (this.transportMode === 'websocket' && !this.authToken) {
      const info = await fetchRemoteRoomInfo(this.roomId);
      if (this.destroyed) return;
      if (info.status === 'invalid' || info.status === 'not-found') {
        this.callbacks.onStatusChange('error', info.message, false);
        return;
      }
      if (info.status === 'ok') {
        this.hasPassword = info.hasPassword;
        if (info.hasPassword && !this.password) {
          skipCachePreviewForPassword = true;
        }
      }
    }

    if (!skipCachePreviewForPassword) {
      const cached = await loadCollabRoomState(this.roomId);
      if (this.destroyed) return;
      if (cached && cached.length > 0) {
        Y.applyUpdate(this.doc, cached, IDB_ORIGIN);
        if (isYDocInitialized(this.doc)) {
          this.callbacks.onRemoteRoleChange(yDocToRoleDocument(this.doc));
        }
      } else if (fallbackRole && !isYDocInitialized(this.doc) && this.transportMode === 'local') {
        replaceYDocFromRole(this.doc, fallbackRole, 'init');
      }
    }

    if (this.transportMode === 'local') {
      await this.startLocalTransport();
    } else {
      this.startWebSocketTransport();
    }
  }

  private async startLocalTransport(): Promise<void> {
    this.hasPassword = getLocalRoomHasPassword(this.roomId);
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

    this.authed = true;
    this.connectBroadcastChannel();
  }

  private connectBroadcastChannel(): void {
    if (typeof BroadcastChannel === 'undefined') {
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
        reconnectAttempt = 0;
        if (this.authToken || this.password) {
          ws?.send(encodeControlFrame({
            type: 'auth',
            ...(this.authToken ? { token: this.authToken } : {}),
            ...(this.password ? { password: this.password } : {})
          }));
        }
      };

      ws.onmessage = (event: MessageEvent) => {
        if (this.destroyed) return;
        const bytes = event.data instanceof ArrayBuffer
          ? new Uint8Array(event.data)
          : typeof event.data === 'string'
            ? textEncoder.encode(event.data)
            : null;
        if (bytes) this.handleIncomingFrame(bytes);
      };

      ws.onclose = () => {
        ws = null;
        this.authed = false;
        this.synced = false;
        if (this.destroyed || closedByUser) return;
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
      this.authed = true;
      this.connectBroadcastChannel();
      return true;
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
      if (control.type === 'auth-required') {
        this.authed = false;
        this.hasPassword = true;
        this.callbacks.onStatusChange('auth-required', null, true);
      } else if (control.type === 'auth-error') {
        this.authed = false;
        this.hasPassword = true;
        this.authToken = undefined;
        this.password = undefined;
        this.callbacks.onStatusChange('auth-required', control.message, true);
      } else if (control.type === 'auth-ok') {
        this.authed = true;
        this.hasPassword = control.hasPassword;
        this.synced = true;
        this.callbacks.onStatusChange('connected', null, control.hasPassword);
        this.sendSyncStep1();
        this.broadcastLocalAwareness();
      } else if (control.type === 'error') {
        this.callbacks.onStatusChange('error', control.message, this.hasPassword);
      }
      return;
    }

    if (!this.authed) return;

    if (frameType === MSG_SYNC) {
      const decoder = decoding.createDecoder(payload);
      const replyEncoder = encoding.createEncoder();
      syncProtocol.readSyncMessage(decoder, replyEncoder, this.doc, REMOTE_ORIGIN);
      if (encoding.length(replyEncoder) > 0) {
        this.transport?.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEncoder)));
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
    this.scheduleIndexedDbSave();

    if (origin !== REMOTE_ORIGIN && origin !== IDB_ORIGIN && this.authed) {
      const enc = encoding.createEncoder();
      syncProtocol.writeUpdate(enc, update);
      this.transport?.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc)));
    }

    if (origin === REMOTE_ORIGIN || origin === this.undoManager) {
      if (isYDocInitialized(this.doc)) {
        this.callbacks.onRemoteRoleChange(yDocToRoleDocument(this.doc));
      }
    }
  };

  private handleAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown
  ): void => {
    if (this.destroyed || !this.authed) return;
    if (origin === REMOTE_ORIGIN) {
      if (changes.added.length > 0) {
        this.broadcastLocalAwareness();
      }
      return;
    }
    const changedClients = [...changes.added, ...changes.updated, ...changes.removed];
    if (!changedClients.length) return;
    const encoded = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients);
    this.transport?.send(encodePrefixedFrame(MSG_AWARENESS, encoded));
  };

  private handleAwarenessChange = (): void => {
    if (this.destroyed) return;
    const peers: RemotePeerPresence[] = [];
    this.awareness.getStates().forEach((rawState, clientId) => {
      if (clientId === this.doc.clientID) return;
      const state = rawState as AwarenessUserState | null;
      if (!state || typeof state.name !== 'string') return;
      peers.push({
        clientId,
        name: state.name,
        color: typeof state.color === 'string' ? state.color : '#38bdf8',
        selectedIds: Array.isArray(state.selectedIds)
          ? state.selectedIds.filter((id): id is string => typeof id === 'string')
          : [],
        cursor: state.cursor && typeof state.cursor.x === 'number' && typeof state.cursor.y === 'number'
          ? state.cursor
          : null
      });
    });
    peers.sort((a, b) => a.clientId - b.clientId);
    this.callbacks.onPeersChange(peers);
  };

  private publishLocalAwareness(): void {
    this.awareness.setLocalState({
      name: this.profile.name,
      color: this.profile.color,
      selectedIds: this.selectedIds,
      cursor: this.cursor
    } satisfies AwarenessUserState);
  }

  private broadcastLocalAwareness(): void {
    if (!this.authed) return;
    const encoded = awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]);
    this.transport?.send(encodePrefixedFrame(MSG_AWARENESS, encoded));
  }

  private scheduleIndexedDbSave(): void {
    if (this.idbSaveTimer) clearTimeout(this.idbSaveTimer);
    this.idbSaveTimer = setTimeout(() => {
      this.idbSaveTimer = null;
      if (this.destroyed) return;
      void saveCollabRoomState(this.roomId, Y.encodeStateAsUpdate(this.doc));
    }, IDB_SAVE_DEBOUNCE_MS);
  }

  isSynced(): boolean {
    return this.synced && this.authed;
  }

  applyLocalDiff(before: RoleDocument, after: RoleDocument): boolean {
    const mutated = applyRoleDiffToYDoc(this.doc, before, after, LOCAL_YJS_ORIGIN);
    if (mutated) {
      this.undoManager.stopCapturing();
    }
    return mutated;
  }

  replaceFromRole(role: RoleDocument): void {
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
    this.pendingCursor = point;
    if (this.cursorTimer) return;
    this.flushCursor();
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = null;
      if (this.pendingCursor !== undefined) {
        this.flushCursor();
      }
    }, CURSOR_THROTTLE_MS);
  }

  private flushCursor(): void {
    if (this.pendingCursor === undefined) return;
    const next = this.pendingCursor;
    this.pendingCursor = undefined;
    if (
      (next === null && this.cursor === null) ||
      (next && this.cursor && next.x === this.cursor.x && next.y === this.cursor.y)
    ) {
      return;
    }
    this.cursor = next;
    this.publishLocalAwareness();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    if (this.idbSaveTimer) clearTimeout(this.idbSaveTimer);
    if (this.authed) {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'leave');
    }
    void saveCollabRoomState(this.roomId, Y.encodeStateAsUpdate(this.doc));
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
