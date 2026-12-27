import { collabRoomPath, placementProtocolForRoom, COMPACT_PLACEMENT_PROTOCOL, PLACEMENT_UPGRADE_MESSAGE } from './placementRoomProtocol';
import { enablePlacementSlots } from './rolePlacementSlots';
import { createRoleHistoryPatch } from '../editor/editorRoleHistoryPatch';
import { recoveryChanges } from './recoveryChanges';
import { saveRecovery } from './recoveryStore';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import type * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import type {
  CollabConnectionStatus,
  CollabCursorPoint,
  CollabHistoryStepStatus,
  CollabHistorySyncAction,
  CollabHistorySyncPayload,
  DragPreview,
  CollabPeerProfile,
  CollabTransportMode,
  RemotePeerPresence
} from '../../types/collab';
import type { RoleHistoryPatch } from '../editor/editorHistoryTypes';
import type { RoleDocument } from '../../types/role';
import { LIVE_BATCH, unpackLiveBatch } from './liveBatch';
import { MSG_LIVE } from './livePresence';
import {
  decodeControlFrame,
  encodeControlFrame,
  encodePrefixedFrame,
  encodeTextBytes,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_SYNC
} from './collabFrameProtocol';
import {
  authenticateRemoteRoom,
  createCollabRoomOnServer,
  fetchRemoteRoomInfo,
  getCollabApiBase,
  localAccess,
  toWebSocketUrl,
  verifyLocalRoomPassword,
  type CreateRemoteRoomResult
} from './collabWire';
import { CollabPersistenceManager, IDB_ORIGIN, restoreSessionState, type RestoredSessionState } from './collabPersistence';
import { mayShrinkSyncUpdate } from './collabSyncCompaction';
import { tryCompactSyncUpdate } from './roomCacheWriter';
import { CollabPresenceController } from './collabPresenceController';
import {
  applyRoleDiffToYDoc,
  applyRolePatchToYDoc,
  createRoleProjection,
  getRoleYRoots,
  isYDocInitialized,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole,
  retainYjsDecorationIds
} from './roleYjsSchema';
import { createRoleUndoManager, type RoleUndoManager } from './roleUndo';

export {
  authenticateRemoteRoom,
  createCollabRoomOnServer,
  getCollabApiBase,
  verifyLocalRoomPassword,
  type CreateRemoteRoomResult
};

const REMOTE_ORIGIN = 'remote-sync';
const LARGE_SYNC_UPDATE_BYTES = 256 * 1024;
const INITIAL_SYNC_TIMEOUT_MS = 30_000;

interface CollabTransport {
  retryPendingConnection?(): void;
  bufferedAmount?(): number;
  send(frame: Uint8Array): void;
  submitAuth(auth: { token?: string; password?: string }): void;
  destroy(): void;
}

export interface CollabSessionCallbacks {
  onRecoveryFailure?(): void;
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

export class CollabSessionEngine {
  readonly roomId: string;
  readonly transportMode: CollabTransportMode;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly undoManager: RoleUndoManager;

  private readonly readRole: () => RoleDocument;
  private readonly callbacks: CollabSessionCallbacks;
  private readonly persistence: CollabPersistenceManager;
  private readonly presence: CollabPresenceController;
  private activeMeta: Y.Map<unknown>;
  private transport: CollabTransport | null = null;
  private destroyed = false;
  private suspended = false;
  private synced = false;
  private authed = false;
  private cacheRestored = false;
  private accessGranted = false;
  private hasPassword = false;
  private authToken?: string;
  private password?: string;

  constructor(config: CollabSessionConfig) {
    this.roomId = config.roomId;
    this.transportMode = config.transportMode;
    this.callbacks = config.callbacks;
    this.authToken = config.authToken;
    this.password = config.password;

    this.doc = new Y.Doc();
    this.activeMeta = getRoleYRoots(this.doc).meta;
    this.readRole = createRoleProjection(this.doc);
    this.undoManager = createRoleUndoManager(this.doc);
    this.persistence = new CollabPersistenceManager(this.roomId);
    this.presence = new CollabPresenceController(
      this.doc,
      this.transportMode,
      config.profile,
      REMOTE_ORIGIN,
      {
        isAuthed: () => this.authed,
        isDestroyed: () => this.destroyed,
        bufferedAmount: () => this.transport?.bufferedAmount?.() ?? 0,
        send: (frame) => this.transport?.send(frame),
        onPeersChange: (peers) => this.callbacks.onPeersChange(peers),
        onMotion: this.callbacks.onMotion
          ? (peers, dragging) => this.callbacks.onMotion?.(peers, dragging)
          : undefined
      }
    );
    this.awareness = this.presence.awareness;

    this.doc.on('update', this.handleDocUpdate);
    void this.bootstrap(config.fallbackRole);
  }

  get peers(): RemotePeerPresence[] {
    return this.presence.getPeers();
  }

  committedRole(): RoleDocument {
    return this.readRole();
  }

  retainDecorationIds(snapshot: RoleDocument, ids: readonly string[]): string[] {
    return retainYjsDecorationIds(this.doc, snapshot, ids);
  }

  canEdit(): boolean {
    return this.accessGranted && !this.destroyed && !this.suspended && isYDocInitialized(this.doc);
  }

  isSynced(): boolean {
    return this.synced && this.authed && !this.destroyed;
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
      if (!this.destroyed) {
        this.callbacks.onStatusChange('error', 'Cannot restore local room data', this.hasPassword);
      }
      return false;
    }
    if (!isYDocInitialized(this.doc) && fallbackRole) replaceYDocFromRole(this.doc, fallbackRole, 'init');
    this.connectBroadcastChannel();
    return true;
  }

  private grantAccess(cached: RestoredSessionState | null): void {
    this.persistence.applyCachedAndReloadCheckpoint(this.doc, cached);
    this.cacheRestored = true;
    this.authed = true;
    this.accessGranted = true;
    if (isYDocInitialized(this.doc)) this.callbacks.onRemoteRoleChange(this.readRole());
  }

  private connectBroadcastChannel(): void {
    this.presence.enableLocalBroadcastLive();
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
    this.presence.broadcastLocalAwareness();
  }

  private startWebSocketTransport(): void {
    let ws: WebSocket | null = null;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closedByUser = false;
    let syncTimer: ReturnType<typeof setTimeout> | undefined;

    const clearSyncTimer = () => {
      if (syncTimer !== undefined) clearTimeout(syncTimer);
      syncTimer = undefined;
    };
    const armSyncTimer = (socket: WebSocket) => {
      clearSyncTimer();
      syncTimer = setTimeout(() => {
        syncTimer = undefined;
        // An open transport alone does not prove the initial document arrived.
        if (ws === socket && !this.synced && !this.destroyed && !closedByUser) socket.close();
      }, INITIAL_SYNC_TIMEOUT_MS);
    };

    const connect = () => {
      reconnectTimer = null;
      if (this.destroyed || closedByUser || ws) return;
      this.callbacks.onStatusChange(
        reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
        null,
        this.hasPassword
      );
      const url = toWebSocketUrl(getCollabApiBase(), collabRoomPath(this.roomId, 'ws'));
      const socket = new WebSocket(url);
      ws = socket;
      socket.binaryType = 'arraybuffer';

      socket.onopen = () => {
        if (this.destroyed || closedByUser || socket !== ws) {
          socket.close();
          return;
        }
        if (this.authToken || this.password) {
          socket.send(
            encodeControlFrame({
              type: 'auth',
              ...(this.authToken ? { token: this.authToken } : {}),
              ...(this.password ? { password: this.password } : {})
            })
          );
        }
      };

      armSyncTimer(socket);
      // Keep sync packets behind the authenticated cache restore, in wire order.
      let incoming = Promise.resolve();
      ws.onmessage = (event: MessageEvent) => {
        if (this.destroyed) return;
        const bytes =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : typeof event.data === 'string'
              ? encodeTextBytes(event.data)
              : null;
        if (!bytes) return;
        incoming = incoming
          .then(async () => {
            if (this.destroyed || socket !== ws) return;
            const control = bytes[0] === MSG_CONTROL ? decodeControlFrame(bytes.subarray(1)) : null;
            if (control?.type === 'auth-ok') {
              if (this.authed) return;
              const expectedProtocol = placementProtocolForRoom(this.roomId);
              if (!expectedProtocol || control.placementProtocol !== COMPACT_PLACEMENT_PROTOCOL) {
                closedByUser = true;
                clearSyncTimer();
                this.accessGranted = false;
                this.callbacks.onStatusChange('error', PLACEMENT_UPGRADE_MESSAGE, this.hasPassword);
                socket.close();
                return;
              }
              enablePlacementSlots(this.doc, true);
              try {
                const cached = this.cacheRestored ? null : await restoreSessionState(this.roomId);
                if (this.destroyed || socket !== ws) return;
                this.grantAccess(cached);
              } catch {
                if (this.destroyed || socket !== ws) return;
                closedByUser = true;
                clearSyncTimer();
                ws = null;
                socket.close();
                this.callbacks.onStatusChange('error', 'Cannot restore local room data', this.hasPassword);
                return;
              }
            }
            const waitingForPassword =
              control?.type === 'auth-error' ||
              (control?.type === 'auth-required' && !this.authToken && !this.password);
            if (control?.type === 'error') {
              closedByUser = true;
              clearSyncTimer();
              this.callbacks.onStatusChange('error', control.message, this.hasPassword);
              socket.close();
              return;
            }
            if (waitingForPassword) clearSyncTimer();

            if (this.authed && bytes[0] === MSG_SYNC) {
              const decoder = decoding.createDecoder(bytes.subarray(1));
              const message = decoding.readVarUint(decoder);
              if (message === syncProtocol.messageYjsSyncStep2) clearSyncTimer();
              if (message === syncProtocol.messageYjsSyncStep1) {
                const vector = decoding.readVarUint8Array(decoder);
                const original = Y.encodeStateAsUpdate(this.doc, vector);
                let update = original;
                if (original.byteLength >= LARGE_SYNC_UPDATE_BYTES && typeof Worker !== 'undefined' &&
                    mayShrinkSyncUpdate(this.doc, vector)) {
                  const smaller = await tryCompactSyncUpdate(Y.encodeStateAsUpdate(this.doc), vector);
                  if (smaller && smaller.byteLength < original.byteLength) update = smaller;
                }
                if (this.destroyed || !this.authed || socket !== ws || socket.readyState !== WebSocket.OPEN) return;
                const enc = encoding.createEncoder();
                encoding.writeVarUint(enc, syncProtocol.messageYjsSyncStep2);
                encoding.writeVarUint8Array(enc, update);
                socket.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc)));
                return;
              }
            }
            if (bytes[0] === MSG_CONTROL) {
              if (control) this.handleControlFrame(control);
              if (this.synced) reconnectAttempt = 0;
              return;
            }
            this.handleIncomingFrame(bytes);
            if (this.synced) reconnectAttempt = 0;
          })
          .catch(() => socket.close());
      };

      ws.onclose = () => {
        if (socket !== ws) return;
        clearSyncTimer();
        ws = null;
        this.authed = false;
        this.synced = false;
        if (this.destroyed || closedByUser) return;
        this.presence.resetPresence();
        this.presence.publishLocalAwareness();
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
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(frame);
      },
      retryPendingConnection: () => {
        if (reconnectTimer === null) return;
        clearTimeout(reconnectTimer);
        connect();
      },
      bufferedAmount: () => ws?.bufferedAmount ?? 0,
      submitAuth: (auth) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          if (!this.synced) armSyncTimer(ws);
          ws.send(encodeControlFrame({ type: 'auth', ...auth }));
        }
      },
      destroy: () => {
        closedByUser = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        clearSyncTimer();
        ws?.close();
        ws = null;
      }
    };

    connect();
  }

  async submitPassword(password: string): Promise<boolean> {
    if (this.transportMode === 'local') {
      const ok = await verifyLocalRoomPassword(this.roomId, password);
      if (this.destroyed) return false;
      if (!ok) {
        this.password = undefined;
        this.callbacks.onStatusChange('auth-required', 'Invalid room password', true);
        return false;
      }
      this.password = password;
      return this.unlockLocal();
    }

    let token: string | null = null;
    try {
      token = await authenticateRemoteRoom(this.roomId, password);
    } catch {
      if (this.destroyed) return false;
      this.password = undefined;
      this.callbacks.onStatusChange('auth-required', 'Failed to verify room password', true);
      return false;
    }
    if (this.destroyed) return false;
    if (!token) {
      this.password = undefined;
      this.callbacks.onStatusChange('auth-required', 'Invalid room password', true);
      return false;
    }
    this.authToken = token;
    this.password = undefined;
    this.transport?.submitAuth({ token });
    return true;
  }

  private handleControlFrame(control: NonNullable<ReturnType<typeof decodeControlFrame>>): void {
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
      this.hasPassword = control.hasPassword;
      if (control.liveBatch === true) {
        this.transport?.send(encodeControlFrame({ type: 'live-batch-ready' }));
      }
      if (control.compactTransform === true && control.live === 1) {
        this.transport?.send(encodeControlFrame({ type: 'compact-transform-ready' }));
      }
      this.sendSyncStep1();
      this.presence.applyAuthCapabilities(
        control.live === 1,
        control.liveBatch === true,
        control.compactTransform === true
      );
    }
  }

  private handleIncomingFrame(bytes: Uint8Array): void {
    if (bytes.length < 1) return;
    const frameType = bytes[0];
    const payload = bytes.subarray(1);

    if (frameType === MSG_CONTROL) {
      const control = decodeControlFrame(payload);
      if (control) this.handleControlFrame(control);
      return;
    }

    if (!this.authed) return;

    if (frameType === MSG_SYNC) {
      const decoder = decoding.createDecoder(payload);
      const replyEncoder = encoding.createEncoder();
      const message = syncProtocol.readSyncMessage(decoder, replyEncoder, this.doc, REMOTE_ORIGIN, (error) => {
        throw error;
      });
      if (encoding.length(replyEncoder) > 0) {
        this.transport?.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEncoder)));
      }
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

    if (frameType === LIVE_BATCH && this.presence.supportsLiveBatch) {
      const frames = unpackLiveBatch(payload);
      if (!frames.length) return;
      this.presence.beginLiveBatch(() => {
        for (const frame of frames) this.handleIncomingFrame(frame);
      });
      return;
    }

    if (frameType === MSG_LIVE) {
      this.presence.handleIncomingLiveMotion(payload);
      return;
    }

    if (frameType === MSG_AWARENESS) {
      this.presence.applyRemoteAwarenessUpdate(payload);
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
    if (this.cacheRestored && origin !== IDB_ORIGIN) {
      this.persistence.enqueueUpdate(update);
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

  private recoverySequence = 0;

  private async recordEdit(before: RoleDocument, after: RoleDocument, patch?: RoleHistoryPatch) {
    if (typeof indexedDB === 'undefined') throw new Error('Local history unavailable');
    const delta = patch ?? createRoleHistoryPatch(before, after);
    if (!delta) return;
    const changes = recoveryChanges(delta);
    if (!changes.length) return;
    const source = String(this.doc.clientID);
    await saveRecovery({
      room: this.transportMode + ':' + this.roomId,
      source, operation: source + ':' + ++this.recoverySequence, created: Date.now(), changes
    }, () => {
      if (!this.destroyed) this.callbacks.onRecoveryFailure?.();
    });
  }

  private commitEdit(before: RoleDocument, after: RoleDocument, txId?: string, patch?: RoleHistoryPatch): boolean {
    if (!this.canEdit()) return false;
    if (txId !== undefined) this.undoManager.beginTaggedTransaction(txId);
    try {
      const mutated = patch
        ? applyRolePatchToYDoc(this.doc, before, after, patch, LOCAL_YJS_ORIGIN)
        : applyRoleDiffToYDoc(this.doc, before, after, LOCAL_YJS_ORIGIN);
      if (mutated) {
        this.undoManager.stopCapturing();
        this.saveLocalHistory(before, after, patch);
      }
      return mutated;
    } finally {
      if (txId !== undefined) this.undoManager.endTaggedTransaction();
    }
  }

  private saveLocalHistory(before: RoleDocument, after: RoleDocument, patch?: RoleHistoryPatch) {
    void this.recordEdit(before, after, patch).catch(() => {
      if (!this.destroyed) this.callbacks.onRecoveryFailure?.();
    });
  }

  applyLocalPatch(before: RoleDocument, after: RoleDocument, patch: RoleHistoryPatch, txId?: string): boolean {
    return this.commitEdit(before, after, txId, patch);
  }

  applyLocalDiff(before: RoleDocument, after: RoleDocument, txId?: string): boolean {
    return this.commitEdit(before, after, txId);
  }

  replaceFromRole(role: RoleDocument, txId?: string): void {
    if (!this.canEdit()) return;
    const before = this.readRole();
    if (txId !== undefined) this.undoManager.beginTaggedTransaction(txId);
    try {
      replaceYDocFromRole(this.doc, role, LOCAL_YJS_ORIGIN);
      this.undoManager.stopCapturing();
      this.saveLocalHistory(before, role);
    } finally {
      if (txId !== undefined) this.undoManager.endTaggedTransaction();
    }
  }

  undo(txId?: string): CollabHistoryStepStatus {
    return this.undoManager.undoByTxId(txId);
  }

  redo(txId?: string): CollabHistoryStepStatus {
    return this.undoManager.redoByTxId(txId);
  }

  syncHistoryState(action: CollabHistorySyncAction, liveRoleCrdtTxIds?: CollabHistorySyncPayload): void {
    if (action === 'clear') {
      this.undoManager.clearAll();
      return;
    }
    if (action === 'clear-redo') {
      this.undoManager.clearRedoStack();
      return;
    }
    if (action === 'reconcile' && liveRoleCrdtTxIds) {
      this.undoManager.reconcileStacks(liveRoleCrdtTxIds.past, liveRoleCrdtTxIds.future);
    }
  }

  setLocalProfile(profile: CollabPeerProfile): void {
    this.presence.setLocalProfile(profile);
  }

  setLocalSelection(selectedIds: readonly string[]): void {
    this.presence.setLocalSelection(selectedIds);
  }

  setLocalCursor(point: CollabCursorPoint | null): void {
    this.presence.setLocalCursor(point);
  }

  setLocalTransformPreview(preview: DragPreview | null): void {
    this.presence.setLocalTransformPreview(preview);
  }

  setLocalDragPreview(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void {
    this.presence.setLocalDragPreview(preview, cursor);
  }

  checkpointForReload(shareWithNextTab = false): void {
    this.persistence.checkpointForReload(shareWithNextTab);
  }

  retryPendingConnection(): void {
    this.transport?.retryPendingConnection?.();
  }

  suspendForPageCache(): void {
    if (this.destroyed || this.suspended || !this.transport) return;
    this.suspended = true;
    this.presence.suspend();
    this.authed = this.synced = false;
    this.transport.destroy();
    this.transport = null;
    this.persistence.flush();
  }

  resumeFromPageCache(): void {
    if (this.destroyed || !this.suspended) return;
    this.suspended = false;
    this.presence.publishLocalAwareness();
    if (this.transportMode === 'websocket') this.startWebSocketTransport();
    else void this.unlockLocal();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.presence.destroy();
    this.destroyed = true;
    this.persistence.destroy();
    this.transport?.destroy();
    this.transport = null;
    this.doc.off('update', this.handleDocUpdate);
    this.undoManager.destroy();
    this.doc.destroy();
  }
}
