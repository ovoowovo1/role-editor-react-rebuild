import * as awarenessProtocol from 'y-protocols/awareness';
import type * as Y from 'yjs';
import type {
  CollabCursorPoint,
  CollabPeerProfile,
  CollabTransportMode,
  DragPreview,
  RemotePeerPresence
} from '../../types/collab';
import { encodePrefixedFrame, MSG_AWARENESS } from './collabFrameProtocol';
import { isQueueableMotion, QUEUED_LIVE } from './liveBatch';
import { encodeCompact } from './compactTransform';
import { decodeMotion, encodeMotion, type Motion } from './livePresence';

const PRESENCE_THROTTLE_MS = 33;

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
  return (
    !!value &&
    !value.transform &&
    typeof value.dragId === 'string' &&
    Number.isFinite(value.dx) &&
    Number.isFinite(value.dy) &&
    Array.isArray(value.items) &&
    value.items.length > 0 &&
    value.items.every(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        Number.isFinite(item.x) &&
        Number.isFinite(item.y)
    )
  );
}

// A full snapshot can be repeated by a cursor-only packet or a keyframe.
// Only a changed preview should acquire a newer overlap order. Relative
// translations share their immutable origin list, so the hot path is O(1).
function sameDragPreview(a: DragPreview, b: DragPreview): boolean {
	if (a === b) return true;
	if (
		a.dragId !== b.dragId ||
		a.transform !== b.transform ||
		a.dx !== b.dx ||
		a.dy !== b.dy ||
		a.items.length !== b.items.length
	)
		return false;
	if (a.items === b.items) return true;
	return a.items.every((item, index) => {
		const other = b.items[index];
		return (
			item.id === other.id &&
			Object.is(item.x, other.x) &&
			Object.is(item.y, other.y) &&
			(!a.transform ||
				(Object.is(item.rotation, other.rotation) &&
					Object.is(item.scaleX, other.scaleX) &&
					Object.is(item.scaleY, other.scaleY)))
		);
	});
}

export interface PresenceTransportBridge {
  isAuthed(): boolean;
  isDestroyed(): boolean;
  bufferedAmount(): number;
  send(frame: Uint8Array): void;
  onPeersChange(peers: RemotePeerPresence[]): void;
  onMotion?(peers: RemotePeerPresence[], dragging: boolean): void;
}

export class CollabPresenceController {
  readonly awareness: awarenessProtocol.Awareness;
  supportsLive: boolean;
  supportsLiveBatch = false;
  private supportsCompactTransform = false;
  live: boolean;

  private readonly doc: Y.Doc;
  private readonly transportMode: CollabTransportMode;
  private readonly remoteOrigin: string;
  private readonly bridge: PresenceTransportBridge;
  private profile: CollabPeerProfile;
  private selectedIds: string[] = [];
  private cursor: CollabCursorPoint | null = null;
  private dragPreview: LocalDragPreview | null = null;
  private pendingDrag?: LocalDragPreview;
  private batchMotion: { hasMotion: boolean; dragging: boolean } | null = null;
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

  constructor(
    doc: Y.Doc,
    transportMode: CollabTransportMode,
    profile: CollabPeerProfile,
    remoteOrigin: string,
    bridge: PresenceTransportBridge
  ) {
    this.doc = doc;
    this.transportMode = transportMode;
    this.profile = { ...profile };
    this.remoteOrigin = remoteOrigin;
    this.bridge = bridge;
    this.supportsLive = this.live = transportMode === 'local';

    this.awareness = new awarenessProtocol.Awareness(doc);
    this.awareness.on('update', this.handleAwarenessUpdate);
    this.awareness.on('change', this.handleAwarenessChange);
    this.publishLocalAwareness();
  }

  getPeers(): RemotePeerPresence[] {
    return this.peers;
  }

  enableLocalBroadcastLive(): void {
    this.supportsLive = true;
    this.live = [...this.awareness.getStates()].every(
      ([id, state]) => id === this.doc.clientID || state.live === 1
    );
    // Page-cache suspension clears advertised capabilities. Restore them
    // before the new channel sends its initial presence handshake.
    this.publishLocalAwareness();
  }

  applyAuthCapabilities(live: boolean, liveBatch: boolean, compactTransform = false): void {
    this.supportsLive = this.live = live;
    this.supportsLiveBatch = liveBatch;
    this.supportsCompactTransform = live && compactTransform && this.transportMode === 'websocket';
    this.publishLocalAwareness();
  }

  beginLiveBatch(run: () => void): void {
    const combined = { hasMotion: false, dragging: false };
    this.batchMotion = combined;
    try {
      run();
    } finally {
      this.batchMotion = null;
    }
    if (combined.hasMotion) this.bridge.onMotion?.(this.peers, combined.dragging);
  }

  handleIncomingLiveMotion(payload: Uint8Array): void {
    if (!this.supportsLive) return;
    const motion = decodeMotion(payload, this.motions, this.supportsCompactTransform);
    if (!motion) return;
    const state = this.awareness.getStates().get(motion.client);
    if (state?.live !== 1 || 'cursor' in state) return;
    const index = this.peers.findIndex((peer) => peer.clientId === motion.client);
    if (index < 0) return;
    const peer = this.peers[index];
    const { cursor, dragPreview } = motion;
    const prev = peer.dragPreview;
    const unchanged = !!prev && !!dragPreview && sameDragPreview(prev, dragPreview);
    const nextPreview = unchanged ? prev : dragPreview;
    // Reuse the immutable snapshot (and origin list) even when the wire sends
    // it again. Preserve the latest sequence and cursor for subsequent deltas.
    this.motions.set(motion.client, unchanged ? { ...motion, dragPreview: nextPreview } : motion);
    this.peers = this.peers.slice();
    const dragOrder = unchanged ? peer.dragOrder : dragPreview ? ++this.dragOrder : undefined;
    this.peers[index] = { ...peer, cursor, dragPreview: nextPreview, dragOrder };
    if (
      !this.bridge.onMotion ||
      !!peer.cursor !== !!cursor ||
      peer.dragPreview?.dragId !== dragPreview?.dragId
    ) {
      this.bridge.onPeersChange(this.peers);
    } else {
      const dragging = !!dragPreview && !unchanged;
      if (this.batchMotion) {
        this.batchMotion.hasMotion = true;
        this.batchMotion.dragging ||= dragging;
      } else {
        this.bridge.onMotion(this.peers, dragging);
      }
    }
  }

  applyRemoteAwarenessUpdate(payload: Uint8Array): void {
    awarenessProtocol.applyAwarenessUpdate(this.awareness, payload, this.remoteOrigin);
  }

  publishLocalAwareness(): void {
    this.awareness.setLocalState({
      name: this.profile.name,
      color: this.profile.color,
      selectedIds: this.selectedIds,
      live: this.supportsLive ? 1 : undefined,
      ...(this.live
        ? {}
        : {
            cursor: this.cursor,
            dragPreview: this.dragPreview?.inspector ? null : this.dragPreview
          })
    } satisfies AwarenessUserState);
  }

  broadcastLocalAwareness(): void {
    if (!this.bridge.isAuthed()) return;
    const encoded = awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]);
    this.bridge.send(encodePrefixedFrame(MSG_AWARENESS, encoded));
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
    if (!this.bridge.isAuthed() || this.bridge.isDestroyed()) return;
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

  resetPresence(): void {
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
    this.pendingDrag = undefined;
    this.pendingCursor = this.pendingDragCursor = undefined;
    this.cursor = this.dragPreview = null;
    this.supportsLive = this.live = this.congested = this.supportsLiveBatch = this.supportsCompactTransform = false;
    const peers = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
    awarenessProtocol.removeAwarenessStates(this.awareness, peers, this.remoteOrigin);
    // A fresh WebSocket cannot receive frames from the closed socket. Peers
    // that stayed connected can reply with their unchanged awareness clock.
    // Forget only the states discarded by this reset, not prior departures.
    if (this.transportMode === 'websocket') {
      for (const id of peers) this.awareness.meta.delete(id);
    }
  }

  suspend(): void {
    if (this.bridge.isAuthed()) this.awareness.setLocalState(null);
    this.resetPresence();
  }

  destroy(): void {
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
    if (this.bridge.isAuthed()) {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'leave');
    }
    this.awareness.off('update', this.handleAwarenessUpdate);
    this.awareness.off('change', this.handleAwarenessChange);
    this.awareness.destroy();
  }

  private handleAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown
  ): void => {
    if (this.bridge.isDestroyed() || !this.bridge.isAuthed()) return;
    if (origin === this.remoteOrigin) return;
    const changedClients = [...changes.added, ...changes.updated, ...changes.removed];
    if (!changedClients.length) return;
    const encoded = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients);
    this.bridge.send(encodePrefixedFrame(MSG_AWARENESS, encoded));
  };

  private handleAwarenessChange = ({
    added,
    updated,
    removed
  }: {
    added: number[];
    updated: number[];
    removed: number[];
  }): void => {
    if (this.bridge.isDestroyed()) return;
    const states = this.awareness.getStates();
    if ([...added, ...updated, ...removed].every((id) => id === this.doc.clientID)) return;
    const live =
      this.supportsLive &&
      [...states].every(([id, state]) => id === this.doc.clientID || state.live === 1);
    if (live !== this.live && this.bridge.isAuthed()) {
      this.live = live;
      if (!live) this.clearLocalPreview(true, false);
      this.publishLocalAwareness();
      if (live) this.sendMotion(true);
    }
    for (const id of removed) {
      this.remoteDrags.delete(id);
      this.motions.delete(id);
    }
    const changed = [...added, ...updated];
    for (const id of changed) {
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
    const currentById = new Map(this.peers.map((peer) => [peer.clientId, peer]));
    // Awareness retains clocks for removed clients. On reconnect it emits
    // "updated" instead of "added", so compare against visible membership.
    const returning = changed.some(
      (id) =>
        id !== this.doc.clientID &&
        states.has(id) &&
        !currentById.has(id)
    );
    const affected = new Set(changed);
    const peers: RemotePeerPresence[] = [];
    this.awareness.getStates().forEach((rawState, clientId) => {
      if (clientId === this.doc.clientID) return;
      const state = rawState as AwarenessUserState | null;
      if (!state || typeof state.name !== 'string') return;
      const current = currentById.get(clientId);
      if (current && !affected.has(clientId)) {
        peers.push(current);
        return;
      }
      const motion = this.motions.get(clientId);
      const previous = current?.selectedIds;
      const rawIds = state.selectedIds;
      let selectedIds: string[];
      if (Array.isArray(rawIds) && previous?.length === rawIds.length &&
          previous.every((id, index) => id === rawIds[index])) {
        selectedIds = previous;
      } else {
        const sanitized = Array.isArray(rawIds) ? rawIds.filter((id): id is string => typeof id === 'string') : [];
        selectedIds = previous?.length === sanitized.length &&
          previous.every((id, index) => id === sanitized[index]) ? previous : sanitized;
      }
      peers.push({
        clientId,
        name: state.name,
        dragPreview: motion ? motion.dragPreview : this.remoteDrags.get(clientId)?.preview,
        dragOrder: motion ? current?.dragOrder : this.remoteDrags.get(clientId)?.order,
        color: typeof state.color === 'string' ? state.color : '#38bdf8',
        selectedIds,
        cursor: motion
          ? motion.cursor
          : state.cursor &&
              typeof state.cursor.x === 'number' &&
              typeof state.cursor.y === 'number'
            ? state.cursor
            : null
      });
    });
    peers.sort((a, b) => a.clientId - b.clientId);
    this.peers = peers;
    this.bridge.onPeersChange(peers);
    if (returning && this.bridge.isAuthed()) {
      // A resumed local tab may remember our clock but have discarded our
      // state. Advance the clock so it accepts this presence as new.
      if (this.transportMode === 'local') this.publishLocalAwareness();
      else this.broadcastLocalAwareness();
      if (this.live && (this.cursor || this.dragPreview)) this.sendMotion(true);
    }
  };

  private queueLocalPreview(preview: LocalDragPreview, cursor?: CollabCursorPoint | null): void {
    if (this.bridge.isDestroyed() || !this.bridge.isAuthed()) return;
    this.pendingDrag = preview;
    this.pendingDragCursor = cursor;
    if (cursor !== undefined) {
      if (this.presenceTimer) clearTimeout(this.presenceTimer);
      this.presenceTimer = null;
      const continuing = this.dragPreview?.dragId === preview.dragId;
      if (continuing && performance.now() - this.lastPresenceSend < PRESENCE_THROTTLE_MS) {
        this.armPresenceTimer();
        return;
      }
    }
    this.schedulePresence();
  }

  private clearLocalPreview(inspector: boolean, broadcast = true): void {
    if (this.bridge.isDestroyed()) return;
    if (this.pendingDrag && Boolean(this.pendingDrag.inspector) === inspector) {
      this.pendingDrag = undefined;
      this.pendingDragCursor = undefined;
    }
    if (!this.dragPreview || Boolean(this.dragPreview.inspector) !== inspector) return;
    this.dragPreview = null;
    if (broadcast && this.bridge.isAuthed()) this.sendMotion(false);
  }

  private sendMotion(start: boolean, replaceable = false): void {
    if (!this.live) {
      this.publishLocalAwareness();
      return;
    }
    const motion = {
      sequence: ++this.sequence,
      cursor: this.cursor,
      dragPreview: this.dragPreview
    };
    const compact = this.supportsCompactTransform && this.dragPreview?.inspector
      ? encodeCompact(this.doc.clientID, motion)
      : null;
    const frame = compact ?? encodeMotion(this.doc.clientID, motion, start);
    if (
      this.supportsLiveBatch &&
      replaceable &&
      !this.dragPreview?.transform &&
      isQueueableMotion(frame)
    ) {
      frame[0] = QUEUED_LIVE;
    }
    this.bridge.send(frame);
  }

  private schedulePresence(): void {
    if (this.presenceTimer || this.bridge.isDestroyed()) return;
    const cursor =
      this.pendingDragCursor === undefined ? this.pendingCursor : this.pendingDragCursor;
    const drag = this.pendingDrag;
    if (cursor === undefined && !drag) return;
    const start = !!drag && drag.dragId !== this.dragPreview?.dragId;
    const queued = this.bridge.bufferedAmount();
    this.congested = this.congested ? queued >= 16384 : queued > 65536;
    const replacesInspector = drag?.inspector && this.dragPreview?.inspector;
    if (this.congested && (!start || replacesInspector)) {
      this.armPresenceTimer();
      return;
    }
    this.pendingCursor = undefined;
    this.pendingDragCursor = undefined;
    this.pendingDrag = undefined;
    const moved =
      cursor !== undefined && (cursor?.x !== this.cursor?.x || cursor?.y !== this.cursor?.y);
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
}
