import {
  COMPACT_PLACEMENT_PROTOCOL, isPlacementRoomId, PLACEMENT_UPGRADE_MESSAGE,
  placementRoomId, supportsPlacementRoom
} from '../src/lib/collab/placementRoomProtocol';
import { QUEUED_LIVE, isQueueableMotion } from '../src/lib/collab/liveBatch';
import { createLiveMotionRelay } from '../worker/src/liveMotionRelay';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket as WsSocket } from 'ws';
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
} from '../src/lib/collab/collabFrameProtocol';
import {
  generateRoomId,
  generateSaltHex,
  generateSecureToken,
  hashRoomPassword,
  verifyRoomPassword
} from '../worker/src/collabProtocol';

interface PeerState {
  ws: WsSocket;
  authed: boolean;
  liveBatch?: boolean;
  clientClocks: Map<number, number>;
}

interface RoomRecord {
  doc: Y.Doc;
  passwordSalt: string | null;
  passwordHash: string | null;
  tokens: Set<string>;
  peers: Set<PeerState>;
}

export interface CollabTestServerHandle {
  port: number;
  setAcceptingWs(accept: boolean): void;
  dropAllSockets(): void;
  revokeAllTokens(): void;
  close(): Promise<void>;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(payload);
}

export async function startCollabTestServer(port = 8787): Promise<CollabTestServerHandle> {
  const rooms = new Map<string, RoomRecord>();
  let acceptingWs = true;

  const getOrCreateRoom = (roomId: string): RoomRecord => {
    let room = rooms.get(roomId);
    if (!room) {
      room = {
        doc: new Y.Doc(),
        passwordSalt: null,
        passwordHash: null,
        tokens: new Set(),
        peers: new Set()
      };
      rooms.set(roomId, room);
    }
    return room;
  };

  const broadcastToOthers = (room: RoomRecord, sender: PeerState, frame: Uint8Array) => {
    for (const peer of room.peers) {
      if (peer === sender || !peer.authed || peer.ws.readyState !== WsSocket.OPEN) continue;
      peer.ws.send(frame);
    }
  };

  const motionRelays = new WeakMap<RoomRecord, ReturnType<typeof createLiveMotionRelay<PeerState>>>();
  const roomRelay = (room: RoomRecord) => {
    let relay = motionRelays.get(room);
    if (!relay) {
      relay = createLiveMotionRelay(
        () => [...room.peers].filter(peer => peer.authed && peer.ws.readyState === WsSocket.OPEN)
          .map(peer => ({ socket: peer, batch: peer.liveBatch === true })),
        (peer, frame) => { if (peer.ws.readyState === WsSocket.OPEN) peer.ws.send(frame); },
        () => room.peers.size
      );
      motionRelays.set(room, relay);
    }
    return relay;
  };

  const sendSyncStep1 = (room: RoomRecord, peer: PeerState) => {
    const enc = encoding.createEncoder();
    syncProtocol.writeSyncStep1(enc, room.doc);
    peer.ws.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc)));
  };

  const broadcastAwarenessRemoval = (room: RoomRecord, sender: PeerState) => {
    if (sender.clientClocks.size === 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, sender.clientClocks.size);
    for (const [clientId, clock] of sender.clientClocks.entries()) {
      encoding.writeVarUint(enc, clientId);
      encoding.writeVarUint(enc, clock + 1);
      encoding.writeVarString(enc, 'null');
    }
    broadcastToOthers(room, sender, encodePrefixedFrame(MSG_AWARENESS, encoding.toUint8Array(enc)));
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const pathname = url.pathname;

    if (pathname === '/api/collab/rooms' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const roomId = placementRoomId(generateRoomId());
        const room = getOrCreateRoom(roomId);
        const password = typeof body.password === 'string' ? body.password.trim() : '';
        if (password) {
          room.passwordSalt = generateSaltHex();
          room.passwordHash = await hashRoomPassword(password, room.passwordSalt);
        }
        if (typeof body.initialStateBase64 === 'string' && body.initialStateBase64) {
          Y.applyUpdate(room.doc, base64ToBytes(body.initialStateBase64), 'init');
        }
        const authToken = generateSecureToken();
        room.tokens.add(authToken);
        writeJson(res, 201, { roomId, hasPassword: Boolean(room.passwordHash), authToken,
          placementProtocol: COMPACT_PLACEMENT_PROTOCOL });
      } catch {
        writeJson(res, 400, { error: 'Invalid JSON body' });
      }
      return;
    }

    const match = /^\/api\/collab\/rooms\/([^/]+)\/(info|auth)$/.exec(pathname);
    if (match) {
      const [, roomId, action] = match;
      if (!isPlacementRoomId(roomId)) {
        writeJson(res, 400, { error: 'Invalid room ID' });
        return;
      }
      if (!supportsPlacementRoom(url, roomId)) {
        writeJson(res, 426, { error: PLACEMENT_UPGRADE_MESSAGE });
        return;
      }
      const room = rooms.get(roomId);
      if (action === 'info' && req.method === 'GET') {
        const peerCount = room ? Array.from(room.peers).filter((p) => p.authed).length : 0;
        writeJson(res, 200, { exists: Boolean(room), hasPassword: Boolean(room?.passwordHash), peerCount });
        return;
      }
      if (action === 'auth' && req.method === 'POST') {
        if (!room) {
          writeJson(res, 401, { error: 'Invalid room password' });
          return;
        }
        const body = await readJsonBody(req).catch(() => ({}));
        const password = typeof body.password === 'string' ? body.password.trim() : '';
        const ok = !room.passwordHash || !room.passwordSalt
          ? true
          : await verifyRoomPassword(password, room.passwordSalt, room.passwordHash);
        if (!ok) {
          writeJson(res, 401, { error: 'Invalid room password' });
          return;
        }
        const authToken = generateSecureToken();
        room.tokens.add(authToken);
        writeJson(res, 200, { authToken });
        return;
      }
    }

    writeJson(res, 404, { error: 'Not found' });
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const match = /^\/api\/collab\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
    if (!match || !isPlacementRoomId(match[1]) || !acceptingWs) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const roomId = match[1];
    if (!supportsPlacementRoom(url, roomId)) {
      socket.end('HTTP/1.1 426 Upgrade Required\r\n\r\n');
      return;
    }
    const capability = { placementProtocol: COMPACT_PLACEMENT_PROTOCOL };
    wss.handleUpgrade(req, socket, head, (ws) => {
      const room = getOrCreateRoom(roomId);
      const hasPassword = Boolean(room.passwordHash);
      const peer: PeerState = { ws, authed: !hasPassword, clientClocks: new Map() };
      room.peers.add(peer);

      if (hasPassword) {
        ws.send(encodeControlFrame({ type: 'auth-required' }));
      } else {
        ws.send(encodeControlFrame({ type: 'auth-ok', live: 1, liveBatch: true, hasPassword: false, ...capability }));
        sendSyncStep1(room, peer);
      }

      ws.on('message', async (raw) => {
        const bytes = raw instanceof Buffer
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : new Uint8Array(Buffer.concat(raw as Buffer[]));
        if (bytes.length < 1) return;
        const frameType = bytes[0];
        const payload = bytes.subarray(1);

        if (frameType === MSG_CONTROL) {
          const control = decodeControlFrame(payload);
          if (control?.type === 'live-batch-ready' && peer.authed) {
            peer.liveBatch = true;
            return;
          }
          if (!control || control.type !== 'auth') return;
          let ok = !room.passwordHash;
          if (!ok && control.token && room.tokens.has(control.token)) {
            ok = true;
          } else if (!ok && control.password && room.passwordSalt && room.passwordHash) {
            ok = await verifyRoomPassword(control.password.trim(), room.passwordSalt, room.passwordHash);
          }
          if (!ok) {
            ws.send(encodeControlFrame({ type: 'auth-error', message: 'Invalid room password' }));
            return;
          }
          peer.authed = true;
          ws.send(encodeControlFrame({ type: 'auth-ok', live: 1, liveBatch: true, hasPassword: Boolean(room.passwordHash), ...capability }));
          sendSyncStep1(room, peer);
          return;
        }

        if (!peer.authed) {
          ws.send(encodeControlFrame({ type: 'auth-required' }));
          return;
        }

        if (frameType === MSG_LIVE || frameType === QUEUED_LIVE) {
          if (bytes.length > 1048576) return;
          try {
            const id = decoding.readVarUint(decoding.createDecoder(payload));
            if (!peer.clientClocks.has(id)) return;
            if (frameType === QUEUED_LIVE) {
              if (!peer.liveBatch || !isQueueableMotion(bytes)) return;
              const frame = bytes.slice();
              frame[0] = MSG_LIVE;
              roomRelay(room).enqueue(peer, frame);
            } else {
              roomRelay(room).discard(peer);
              broadcastToOthers(room, peer, bytes);
            }
          } catch { /* Ignore malformed presence frames. */ }
          return;
        }
        if (frameType === MSG_SYNC) {
          roomRelay(room).discard(peer);
          const dec = decoding.createDecoder(payload);
          const replyEnc = encoding.createEncoder();
          const onUpdate = (update: Uint8Array, origin: unknown) => {
            if (origin !== peer) return;
            const broadcastEnc = encoding.createEncoder();
            syncProtocol.writeUpdate(broadcastEnc, update);
            broadcastToOthers(room, peer, encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(broadcastEnc)));
          };
          room.doc.on('update', onUpdate);
          try {
            syncProtocol.readSyncMessage(dec, replyEnc, room.doc, peer);
          } finally {
            room.doc.off('update', onUpdate);
          }
          if (encoding.length(replyEnc) > 0) {
            ws.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEnc)));
          }
          return;
        }

        if (frameType === MSG_AWARENESS) {
          roomRelay(room).discard(peer);
          try {
            const dec = decoding.createDecoder(payload);
            const count = decoding.readVarUint(dec);
            for (let i = 0; i < count; i += 1) {
              const clientId = decoding.readVarUint(dec);
              const clock = decoding.readVarUint(dec);
              const stateJson = decoding.readVarString(dec);
              if (stateJson === 'null') peer.clientClocks.delete(clientId);
              else peer.clientClocks.set(clientId, clock);
            }
          } catch {
            // Forward anyway
          }
          broadcastToOthers(room, peer, bytes);
        }
      });

      ws.on('close', () => {
        roomRelay(room).discard(peer);
        room.peers.delete(peer);
        broadcastAwarenessRemoval(room, peer);
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo | null;
  const boundPort = address?.port ?? port;

  return {
    port: boundPort,
    setAcceptingWs(accept: boolean) {
      acceptingWs = accept;
    },
    dropAllSockets() {
      for (const room of rooms.values()) {
        for (const peer of Array.from(room.peers)) {
          peer.ws.terminate();
        }
      }
    },
    revokeAllTokens() {
      for (const room of rooms.values()) {
        room.tokens.clear();
      }
    },
    async close() {
      acceptingWs = false;
      for (const room of rooms.values()) {
        for (const peer of Array.from(room.peers)) {
          peer.ws.terminate();
        }
        room.doc.destroy();
      }
      rooms.clear();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
