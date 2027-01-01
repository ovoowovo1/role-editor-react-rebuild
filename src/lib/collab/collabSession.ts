import { reportCollabError } from './collabTelemetry';
import { createRoleHistoryPatch } from '../editor/editorRoleHistoryPatch';
import { getDevTestHooks } from '../dev/testHooks';
import { recoveryChanges } from './recoveryChanges';
import { saveRecovery } from './recoveryStore';
import * as encoding from 'lib0/encoding';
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
import { encodeControlFrame, encodePrefixedFrame, MSG_SYNC, type CollabControlMessage } from './collabFrameProtocol';
import {
  authenticateRemoteRoom,
  createCollabRoomOnServer,
  fetchRemoteRoomInfo,
  getCollabApiBase,
  localAccess,
  verifyLocalRoomPassword,
  type CreateRemoteRoomResult
} from './collabWire';
import { CollabPersistenceManager, IDB_ORIGIN, restoreSessionState, type RestoredSessionState } from './collabPersistence';
import { CollabPresenceController } from './collabPresenceController';
import { dispatchCollabIncomingFrame, type CollabFrameDispatchContext } from './collabFrameDispatch';
import { createBroadcastCollabTransport, createWebSocketCollabTransport, type CollabTransport } from './collabTransports';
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

export { authenticateRemoteRoom, createCollabRoomOnServer, getCollabApiBase, verifyLocalRoomPassword, type CreateRemoteRoomResult };

const REMOTE_ORIGIN = 'remote-sync';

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
  private readonly frameDispatchCtx: CollabFrameDispatchContext;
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
  private recoverySequence = 0;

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
    this.presence = new CollabPresenceController(this.doc, this.transportMode, config.profile, REMOTE_ORIGIN, {
      isAuthed: () => this.authed,
      isDestroyed: () => this.destroyed,
      bufferedAmount: () => this.transport?.bufferedAmount?.() ?? 0,
      send: frame => this.transport?.send(frame),
      onPeersChange: peers => this.callbacks.onPeersChange(peers),
      onMotion: this.callbacks.onMotion ? (peers, dragging) => this.callbacks.onMotion?.(peers, dragging) : undefined
    });
    this.awareness = this.presence.awareness;
    if (import.meta.env.DEV) getDevTestHooks()?.onCollabEngineCreated?.(this);
    this.frameDispatchCtx = {
      doc: this.doc,
      remoteOrigin: REMOTE_ORIGIN,
      presence: this.presence,
      isAuthed: () => this.authed,
      isSynced: () => this.synced,
      hasPassword: () => this.hasPassword,
      markSynced: () => {
        this.synced = true;
      },
      send: frame => this.transport?.send(frame),
      onControlFrame: control => this.handleControlFrame(control),
      onStatusChange: (status, message, hasPassword) => this.callbacks.onStatusChange(status, message, hasPassword)
    };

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
        this.callbacks.onStatusChange('auth-required', this.password ? 'Invalid room password' : null, true);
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
    } catch (error) {

      reportCollabError('collabSession#1', error);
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
    const transport = createBroadcastCollabTransport({
      roomId: this.roomId,
      isDestroyed: () => this.destroyed,
      isAuthed: () => this.authed,
      onIncomingFrame: bytes => this.handleIncomingFrame(bytes)
    });
    if (!transport) {
      this.synced = true;
      this.callbacks.onStatusChange('connected', null, this.hasPassword);
      return;
    }

    this.transport = transport;
    this.synced = true;
    this.callbacks.onStatusChange('connected', null, this.hasPassword);
    this.sendSyncStep1();
    this.presence.broadcastLocalAwareness();
  }

  private startWebSocketTransport(): void {
    this.transport = createWebSocketCollabTransport({
      roomId: this.roomId,
      doc: this.doc,
      isDestroyed: () => this.destroyed,
      isAuthed: () => this.authed,
      isSynced: () => this.synced,
      isCacheRestored: () => this.cacheRestored,
      hasPassword: () => this.hasPassword,
      getCredentials: () => ({ authToken: this.authToken, password: this.password }),
      grantAccess: cached => this.grantAccess(cached),
      denyAccess: () => {
        this.accessGranted = false;
      },
      onDisconnected: () => {
        this.authed = false;
        this.synced = false;
        if (!this.destroyed) {
          this.presence.resetPresence();
          this.presence.publishLocalAwareness();
        }
      },
      onStatusChange: (status, message, hasPassword) => this.callbacks.onStatusChange(status, message, hasPassword),
      onControlFrame: control => this.handleControlFrame(control),
      onIncomingFrame: bytes => this.handleIncomingFrame(bytes)
    });
  }

  private handleControlFrame(control: CollabControlMessage): void {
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
      const liveEnabled = control.live === 1 && !(import.meta.env.DEV && getDevTestHooks()?.forceLegacyCollab);
      if (control.compactTransform === true && liveEnabled) {
        this.transport?.send(encodeControlFrame({ type: 'compact-transform-ready' }));
      }
      this.sendSyncStep1();
      this.presence.applyAuthCapabilities(liveEnabled, control.liveBatch === true, control.compactTransform === true);
    }
  }

  private handleIncomingFrame(bytes: Uint8Array): void {
    dispatchCollabIncomingFrame(this.frameDispatchCtx, bytes);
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
    } catch (error) {

      reportCollabError('collabSession#2', error);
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

  private async recordEdit(before: RoleDocument, after: RoleDocument, patch?: RoleHistoryPatch) {
    if (typeof indexedDB === 'undefined') throw new Error('Local history unavailable');
    const delta = patch ?? createRoleHistoryPatch(before, after);
    if (!delta) return;
    const changes = recoveryChanges(delta);
    if (!changes.length) return;
    const source = String(this.doc.clientID);
    await saveRecovery(
      {
        room: this.transportMode + ':' + this.roomId,
        source,
        operation: source + ':' + ++this.recoverySequence,
        created: Date.now(),
        changes
      },
      () => {
        if (!this.destroyed) this.callbacks.onRecoveryFailure?.();
      }
    );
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
