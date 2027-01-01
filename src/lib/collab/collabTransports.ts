import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import type { CollabConnectionStatus } from '../../types/collab';
import {
  decodeControlFrame,
  encodeControlFrame,
  encodePrefixedFrame,
  encodeTextBytes,
  MSG_CONTROL,
  MSG_SYNC,
  type CollabControlMessage
} from './collabFrameProtocol';
import {
  collabRoomPath,
  COMPACT_PLACEMENT_PROTOCOL,
  PLACEMENT_UPGRADE_MESSAGE,
  placementProtocolForRoom
} from './placementRoomProtocol';
import { getCollabApiBase, toWebSocketUrl } from './collabWire';
import { restoreSessionState, type RestoredSessionState } from './collabPersistence';
import { mayShrinkSyncUpdate } from './collabSyncCompaction';
import { tryCompactSyncUpdate } from './roomCacheWriter';
import { enablePlacementSlots } from './rolePlacementSlots';

const LARGE_SYNC_UPDATE_BYTES = 256 * 1024;
const INITIAL_SYNC_TIMEOUT_MS = 30_000;

export interface CollabTransport {
  retryPendingConnection?(): void;
  bufferedAmount?(): number;
  send(frame: Uint8Array): void;
  submitAuth(auth: { token?: string; password?: string }): void;
  destroy(): void;
}

export interface BroadcastTransportHost {
  roomId: string;
  isDestroyed(): boolean;
  isAuthed(): boolean;
  onIncomingFrame(bytes: Uint8Array): void;
}

export function createBroadcastCollabTransport(host: BroadcastTransportHost): CollabTransport | null {
  if (typeof BroadcastChannel === 'undefined') return null;

  const channel = new BroadcastChannel(`tw-collab:${host.roomId}`);
  channel.onmessage = (event: MessageEvent) => {
    if (host.isDestroyed() || !host.isAuthed()) return;
    const data = event.data;
    if (data instanceof Uint8Array) {
      host.onIncomingFrame(data);
    } else if (data instanceof ArrayBuffer) {
      host.onIncomingFrame(new Uint8Array(data));
    }
  };

  return {
    send: (frame) => {
      if (!host.isDestroyed()) channel.postMessage(frame);
    },
    submitAuth: () => undefined,
    destroy: () => {
      channel.close();
    }
  };
}

export interface WebSocketTransportHost {
  roomId: string;
  doc: Y.Doc;
  isDestroyed(): boolean;
  isAuthed(): boolean;
  isSynced(): boolean;
  isCacheRestored(): boolean;
  hasPassword(): boolean;
  getCredentials(): { authToken?: string; password?: string };
  grantAccess(cached: RestoredSessionState | null): void;
  denyAccess(): void;
  onDisconnected(): void;
  onStatusChange(status: CollabConnectionStatus, errorMessage?: string | null, hasPassword?: boolean): void;
  onControlFrame(control: CollabControlMessage): void;
  onIncomingFrame(bytes: Uint8Array): void;
}

export function createWebSocketCollabTransport(host: WebSocketTransportHost): CollabTransport {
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
      if (ws === socket && !host.isSynced() && !host.isDestroyed() && !closedByUser) socket.close();
    }, INITIAL_SYNC_TIMEOUT_MS);
  };

  const connect = () => {
    reconnectTimer = null;
    if (host.isDestroyed() || closedByUser || ws) return;
    host.onStatusChange(
      reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
      null,
      host.hasPassword()
    );
    const url = toWebSocketUrl(getCollabApiBase(), collabRoomPath(host.roomId, 'ws'));
    const socket = new WebSocket(url);
    ws = socket;
    socket.binaryType = 'arraybuffer';

    socket.onopen = () => {
      if (host.isDestroyed() || closedByUser || socket !== ws) {
        socket.close();
        return;
      }
      const { authToken, password } = host.getCredentials();
      if (authToken || password) {
        socket.send(
          encodeControlFrame({
            type: 'auth',
            ...(authToken ? { token: authToken } : {}),
            ...(password ? { password } : {})
          })
        );
      }
    };

    armSyncTimer(socket);
    // Keep sync packets behind the authenticated cache restore, in wire order.
    let incoming = Promise.resolve();
    socket.onmessage = (event: MessageEvent) => {
      if (host.isDestroyed()) return;
      const bytes =
        event.data instanceof ArrayBuffer
          ? new Uint8Array(event.data)
          : typeof event.data === 'string'
            ? encodeTextBytes(event.data)
            : null;
      if (!bytes) return;
      incoming = incoming
        .then(async () => {
          if (host.isDestroyed() || socket !== ws) return;
          const control = bytes[0] === MSG_CONTROL ? decodeControlFrame(bytes.subarray(1)) : null;
          if (control?.type === 'auth-ok') {
            if (host.isAuthed()) return;
            const expectedProtocol = placementProtocolForRoom(host.roomId);
            if (!expectedProtocol || control.placementProtocol !== COMPACT_PLACEMENT_PROTOCOL) {
              closedByUser = true;
              clearSyncTimer();
              host.denyAccess();
              host.onStatusChange('error', PLACEMENT_UPGRADE_MESSAGE, host.hasPassword());
              socket.close();
              return;
            }
            enablePlacementSlots(host.doc, true);
            try {
              const cached = host.isCacheRestored() ? null : await restoreSessionState(host.roomId);
              if (host.isDestroyed() || socket !== ws) return;
              host.grantAccess(cached);
            } catch {
              if (host.isDestroyed() || socket !== ws) return;
              closedByUser = true;
              clearSyncTimer();
              ws = null;
              socket.close();
              host.onStatusChange('error', 'Cannot restore local room data', host.hasPassword());
              return;
            }
          }
          const { authToken, password } = host.getCredentials();
          const waitingForPassword =
            control?.type === 'auth-error' ||
            (control?.type === 'auth-required' && !authToken && !password);
          if (control?.type === 'error') {
            closedByUser = true;
            clearSyncTimer();
            host.onStatusChange('error', control.message, host.hasPassword());
            socket.close();
            return;
          }
          if (waitingForPassword) clearSyncTimer();

          if (host.isAuthed() && bytes[0] === MSG_SYNC) {
            const decoder = decoding.createDecoder(bytes.subarray(1));
            const message = decoding.readVarUint(decoder);
            if (message === syncProtocol.messageYjsSyncStep2) clearSyncTimer();
            if (message === syncProtocol.messageYjsSyncStep1) {
              const vector = decoding.readVarUint8Array(decoder);
              const original = Y.encodeStateAsUpdate(host.doc, vector);
              let update = original;
              if (
                original.byteLength >= LARGE_SYNC_UPDATE_BYTES &&
                typeof Worker !== 'undefined' &&
                mayShrinkSyncUpdate(host.doc, vector)
              ) {
                const smaller = await tryCompactSyncUpdate(Y.encodeStateAsUpdate(host.doc), vector);
                if (smaller && smaller.byteLength < original.byteLength) update = smaller;
              }
              if (host.isDestroyed() || !host.isAuthed() || socket !== ws || socket.readyState !== WebSocket.OPEN) {
                return;
              }
              const enc = encoding.createEncoder();
              encoding.writeVarUint(enc, syncProtocol.messageYjsSyncStep2);
              encoding.writeVarUint8Array(enc, update);
              socket.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc)));
              return;
            }
          }
          if (bytes[0] === MSG_CONTROL) {
            if (control) host.onControlFrame(control);
            if (host.isSynced()) reconnectAttempt = 0;
            return;
          }
          host.onIncomingFrame(bytes);
          if (host.isSynced()) reconnectAttempt = 0;
        })
        .catch((error) => {
          console.error('Collaboration WebSocket message handling failed', error);
          socket.close();
        });
    };

    socket.onclose = () => {
      if (socket !== ws) return;
      clearSyncTimer();
      ws = null;
      host.onDisconnected();
      if (host.isDestroyed() || closedByUser) return;
      reconnectAttempt += 1;
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(4, reconnectAttempt - 1));
      host.onStatusChange('reconnecting', null, host.hasPassword());
      reconnectTimer = setTimeout(connect, delay);
    };

    socket.onerror = () => {
      // onclose will trigger reconnect with backoff
    };
  };

  const transport: CollabTransport = {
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
        if (!host.isSynced()) armSyncTimer(ws);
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
  return transport;
}
