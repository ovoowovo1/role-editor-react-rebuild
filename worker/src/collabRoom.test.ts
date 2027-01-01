import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { describe, expect, it, vi } from 'vitest';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { COMPACT_PLACEMENT_PROTOCOL, collabRoomPath, isPlacementRoomId, PLACEMENT_UPGRADE_MESSAGE } from '../../src/lib/collab/placementRoomProtocol';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject<E = unknown> {
    ctx: unknown;
    env: E;
    constructor(ctx: unknown, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  }
}));

import {
  bytesToBase64,
  decodeControlFrame,
  encodeControlFrame,
  encodePrefixedFrame,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_LIVE,
  MSG_SYNC
} from '../../src/lib/collab/collabFrameProtocol';
import { generateRoomId, generateSaltHex, hashRoomPassword, isValidRoomId, verifyRoomPassword } from './collabProtocol';
import { CollabRoomDurableObject } from './collabRoom';
import worker, { type Env } from './index';

interface MockSocket {
  sent: Uint8Array[];
  attachment: unknown;
  closed?: { code: number; reason: string };
  send(data: ArrayBuffer | Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

function createMockSocket(): MockSocket {
  return {
    sent: [],
    attachment: null,
    send(data) {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
      this.sent.push(bytes);
    },
    close(code = 1000, reason = '') {
      this.closed = { code, reason };
    },
    serializeAttachment(value) {
      this.attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return structuredClone(this.attachment);
    }
  };
}

function createMockDurableObjectState() {
  let meta: {
    password_salt: string | null;
    password_hash: string | null;
    created_at: number;
    updated_at: number;
  } | null = null;
  let snapshot: { state: ArrayBuffer; updated_at: number } | null = null;
  let updates: Array<{ seq: number; payload: ArrayBuffer; created_at: number }> = [];
  let pending: ArrayBuffer | null = null;
  let seq = 0;
  const tokens = new Map<string, { role: string; expires_at: number; revoked_at: number | null }>();
  const authFailures = new Map<string, { fail_count: number; locked_until: number; updated_at: number }>();
  const sockets: MockSocket[] = [];
  let alarmAt: number | null = null;
  let deletedAll = false;

  const sql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const q = query.trim().replace(/\s+/g, ' ');
      let rows: unknown[] = [];

      if (q.startsWith('CREATE TABLE')) {
        // no-op schema creation
      } else if (q.startsWith('SELECT password_salt, password_hash')) {
        rows = meta ? [meta] : [];
      } else if (q.startsWith('INSERT INTO room_meta')) {
        if (q.includes('NULL, NULL')) {
          meta = {
            password_salt: null,
            password_hash: null,
            created_at: bindings[0] as number,
            updated_at: bindings[1] as number
          };
        } else {
          meta = {
            password_salt: bindings[0] as string | null,
            password_hash: bindings[1] as string | null,
            created_at: bindings[2] as number,
            updated_at: bindings[3] as number
          };
        }
      } else if (q.startsWith('UPDATE room_meta SET updated_at')) {
        if (meta) meta.updated_at = bindings[0] as number;
      } else if (q.startsWith('DELETE FROM room_tokens WHERE expires_at')) {
        const now = bindings[0] as number;
        for (const [k, row] of tokens.entries()) {
          if (row.expires_at < now) tokens.delete(k);
        }
      } else if (q.startsWith('DELETE FROM room_tokens WHERE token_hash NOT IN')) {
        const limit = bindings[0] as number;
        if (tokens.size > limit) {
          const kept = [...tokens.entries()].sort((a, b) => b[1].expires_at - a[1].expires_at).slice(0, limit);
          tokens.clear();
          for (const [k, row] of kept) tokens.set(k, row);
        }
      } else if (q.startsWith('DELETE FROM room_tokens WHERE token_hash')) {
        tokens.delete(bindings[0] as string);
      } else if (q.startsWith('INSERT INTO room_tokens')) {
        tokens.set(bindings[0] as string, {
          role: bindings[1] as string,
          expires_at: bindings[2] as number,
          revoked_at: null
        });
      } else if (q.startsWith('UPDATE room_tokens SET revoked_at = ? WHERE token_hash')) {
        const row = tokens.get(bindings[1] as string);
        if (row) row.revoked_at = bindings[0] as number;
      } else if (q.startsWith('UPDATE room_tokens SET revoked_at = ? WHERE revoked_at IS NULL')) {
        for (const row of tokens.values()) {
          if (row.revoked_at === null) row.revoked_at = bindings[0] as number;
        }
      } else if (q.startsWith('SELECT role, expires_at, revoked_at FROM room_tokens')) {
        const row = tokens.get(bindings[0] as string);
        rows = row ? [row] : [];
      } else if (q.startsWith('SELECT fail_count, locked_until FROM auth_failures')) {
        const row = authFailures.get(bindings[0] as string);
        rows = row ? [{ fail_count: row.fail_count, locked_until: row.locked_until }] : [];
      } else if (q.startsWith('INSERT OR REPLACE INTO auth_failures')) {
        authFailures.set(bindings[0] as string, {
          fail_count: bindings[1] as number,
          locked_until: bindings[2] as number,
          updated_at: bindings[3] as number
        });
      } else if (q.startsWith('DELETE FROM auth_failures')) {
        authFailures.delete(bindings[0] as string);
      } else if (q.startsWith('SELECT state FROM y_snapshots')) {
        rows = snapshot ? [{ state: snapshot.state }] : [];
      } else if (q.startsWith('INSERT INTO y_snapshots')) {
        const raw = bindings[0] as Uint8Array;
        snapshot = { state: raw.slice().buffer, updated_at: bindings[1] as number };
      } else if (q.startsWith('SELECT payload FROM y_pending')) {
        rows = pending ? [{ payload: pending }] : [];
      } else if (q.startsWith('INSERT INTO y_pending')) {
        pending = (bindings[0] as Uint8Array).slice().buffer;
      } else if (q.startsWith('DELETE FROM y_pending')) {
        pending = null;
      } else if (q.startsWith('SELECT seq, payload FROM y_updates')) {
        rows = [...updates].sort((a, b) => a.seq - b.seq);
      } else if (q.startsWith('INSERT INTO y_updates')) {
        const raw = bindings[0] as Uint8Array;
        const rowSeq = typeof bindings[2] === 'number' ? bindings[2] : ++seq;
        updates.push({ seq: rowSeq, payload: raw.slice().buffer, created_at: bindings[1] as number });
      } else if (q.startsWith('DELETE FROM y_updates')) {
        updates = [];
      }

      return {
        toArray: () => rows as T[],
        one: () => rows[0] as T
      };
    }
  };

  const background: Promise<unknown>[] = [];
  const state = {
    waitUntil(promise: Promise<unknown>) {
      background.push(promise);
    },
    storage: {
      sql,
      async setAlarm(scheduledTime: number) {
        alarmAt = scheduledTime;
      },
      async deleteAll() {
        deletedAll = true;
        meta = null;
        snapshot = null;
        updates = [];
        pending = null;
        tokens.clear();
        authFailures.clear();
      },
      transactionSync<T>(fn: () => T): T {
        const before = structuredClone({ meta, snapshot, updates, pending, seq, tokens, authFailures });
        try {
          return fn();
        } catch (error) {
          ({ meta, snapshot, updates, pending, seq } = before);
          tokens.clear();
          for (const [token, row] of before.tokens) tokens.set(token, row);
          authFailures.clear();
          for (const [key, row] of before.authFailures) authFailures.set(key, row);
          throw error;
        }
      }
    },
    getAlarmAt: () => alarmAt,
    wasDeletedAll: () => deletedAll,
    getStoredTokenKeys: () => [...tokens.keys()],
    blockConcurrencyWhile(fn: () => Promise<void>) {
      return fn();
    },
    acceptWebSocket(ws: MockSocket) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets;
    }
  };

  return {
    state: state as unknown as DurableObjectState,
    sockets,
    background,
    getSnapshot: () => snapshot,
    getTokenCount: () => tokens.size,
    getPending: () => pending,
    getUpdates: () => updates
  };
}

function asBuf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

describe('collab protocol helpers', () => {
  it('validates room IDs and hashes/verifies room passwords via PBKDF2', async () => {
    const id = generateRoomId();
    expect(isValidRoomId(id)).toBe(true);
    expect(isValidRoomId('../bad')).toBe(false);
    expect(isValidRoomId('short')).toBe(false);

    const salt = generateSaltHex();
    const hash = await hashRoomPassword('my-secret-pw', salt);
    expect(await verifyRoomPassword('my-secret-pw', salt, hash)).toBe(true);
    expect(await verifyRoomPassword('wrong-pw', salt, hash)).toBe(false);
    expect(await verifyRoomPassword('', salt, hash)).toBe(false);
  });

  it('encodes and decodes control frames', () => {
    const frame = encodeControlFrame({ type: 'auth', token: 'abc' });
    expect(frame[0]).toBe(MSG_CONTROL);
    expect(decodeControlFrame(frame.subarray(1))).toEqual({ type: 'auth', token: 'abc' });
  });
});

describe('CollabRoomDurableObject', () => {
  it('does not repeat the sync handshake when an already-open public socket sends its creation token', async () => {
    const mock = createMockDurableObjectState();
    const room = new CollabRoomDurableObject(mock.state, {});
    const created = await room.initRoom();
    const ws = createMockSocket();
    // Public fetch grants access and sends auth-ok / Step 1 before accepting
    // any client frames. A room creator can still send its token on open.
    ws.serializeAttachment({ authed: true, clientClocks: {} });
    await room.webSocketMessage(ws as unknown as WebSocket, asBuf(encodeControlFrame({ type: 'auth', token: created.authToken })));
    expect(ws.sent).toHaveLength(0);
  });

  it('enforces optional room password, syncs Yjs updates between peers, and compacts SQLite on disconnect', async () => {
    const mock = createMockDurableObjectState();
    const room = new CollabRoomDurableObject(mock.state, {});

    // Initialize room with password + initial Yjs state
    const seedDoc = new Y.Doc();
    seedDoc.getMap('meta').set('name', 'Seeded Hero');
    const created = await room.initRoom({
      password: 'room-password',
      initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(seedDoc))
    });
    expect(created.hasPassword).toBe(true);
    expect(created.authToken).toBeTruthy();

    expect(await room.getRoomInfo()).toEqual({ exists: true, hasPassword: true, peerCount: 0 });
    expect(await room.authenticate('wrong')).toEqual({ ok: false });
    const authedB = await room.authenticate('room-password');
    expect(authedB.ok).toBe(true);
    if (!authedB.ok) throw new Error('expected auth ok');

    // Simulate two WebSocket clients connecting
    const wsA = createMockSocket();
    const wsB = createMockSocket();
    mock.sockets.push(wsA, wsB);
    wsA.serializeAttachment({ authed: false, clientClocks: {} });
    wsB.serializeAttachment({ authed: false, clientClocks: {} });

    // Unauthenticated sync frame is rejected with auth-required
    await room.webSocketMessage(wsA as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_SYNC, new Uint8Array([0, 0]))));
    expect(decodeControlFrame(wsA.sent[0].subarray(1))).toEqual({ type: 'auth-required' });

    await room.webSocketMessage(wsA as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_LIVE, new Uint8Array([1, 1, 0]))));
    expect(decodeControlFrame(wsA.sent[1].subarray(1))).toEqual({ type: 'auth-required' });
    expect(wsB.sent).toHaveLength(0);

    // Authenticate both sockets via control frame
    wsA.sent.length = 0;
    await room.webSocketMessage(wsA as unknown as WebSocket, asBuf(encodeControlFrame({ type: 'auth', token: created.authToken })));
    expect(decodeControlFrame(wsA.sent[0].subarray(1))).toEqual({
      type: 'auth-ok',
      live: 1,
      liveBatch: true,
      compactTransform: true,
      hasPassword: true,
      placementProtocol: COMPACT_PLACEMENT_PROTOCOL
    });
    expect(wsA.sent[1][0]).toBe(MSG_SYNC); // Sync Step 1

    await room.webSocketMessage(wsB as unknown as WebSocket, asBuf(encodeControlFrame({ type: 'auth', token: authedB.authToken })));
    expect(await room.getRoomInfo()).toMatchObject({ peerCount: 2 });

    // Peer A sends a Yjs update -> persisted to SQLite & broadcast to Peer B
    const clientDocA = new Y.Doc();
    Y.applyUpdate(clientDocA, Y.encodeStateAsUpdate(seedDoc));
    const updateChunks: Uint8Array[] = [];
    clientDocA.on('update', u => updateChunks.push(u));
    clientDocA.getMap('meta').set('name', 'Updated By A');

    const syncEnc = encoding.createEncoder();
    syncProtocol.writeUpdate(syncEnc, updateChunks[0]);
    wsB.sent.length = 0;
    await room.webSocketMessage(wsA as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(syncEnc))));

    expect(mock.getUpdates().length).toBe(1);
    expect(wsB.sent.length).toBe(1);
    expect(wsB.sent[0][0]).toBe(MSG_SYNC);

    // Peer B applies broadcast update and gets 'Updated By A'
    const clientDocB = new Y.Doc();
    Y.applyUpdate(clientDocB, Y.encodeStateAsUpdate(seedDoc));
    const decB = decoding.createDecoder(wsB.sent[0].subarray(1));
    syncProtocol.readSyncMessage(decB, encoding.createEncoder(), clientDocB, 'remote');
    expect(clientDocB.getMap('meta').get('name')).toBe('Updated By A');

    // Awareness broadcast & cleanup on disconnect
    const awarenessA = new awarenessProtocol.Awareness(clientDocA);
    awarenessA.setLocalState({ name: 'Alice', color: '#ff0066' });
    const awarenessPayload = awarenessProtocol.encodeAwarenessUpdate(awarenessA, [clientDocA.clientID]);
    wsB.sent.length = 0;
    await room.webSocketMessage(wsA as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_AWARENESS, awarenessPayload)));
    expect(wsB.sent.length).toBe(1);
    expect(wsB.sent[0][0]).toBe(MSG_AWARENESS);

    const before = mock.getUpdates().length;
    const motion = (id: number) => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, id);
      encoding.writeVarUint(enc, 1);
      encoding.writeUint8(enc, 0);
      return encodePrefixedFrame(MSG_LIVE, encoding.toUint8Array(enc));
    };
    wsB.sent.length = 0;
    await room.webSocketMessage(wsA as unknown as WebSocket, asBuf(motion(clientDocB.clientID)));
    expect(wsB.sent).toHaveLength(0);
    await room.webSocketMessage(wsA as unknown as WebSocket, asBuf(motion(clientDocA.clientID)));
    expect(wsB.sent).toEqual([motion(clientDocA.clientID)]);
    expect(mock.getUpdates()).toHaveLength(before);

    wsB.sent.length = 0;
    mock.sockets.splice(mock.sockets.indexOf(wsA), 1);
    await room.webSocketClose(wsA as unknown as WebSocket);
    // Peer B receives awareness removal frame for A
    expect(wsB.sent.some(frame => frame[0] === MSG_AWARENESS)).toBe(true);

    // Last socket closes -> updates compacted into y_snapshots
    mock.sockets.splice(mock.sockets.indexOf(wsB), 1);
    await room.webSocketClose(wsB as unknown as WebSocket);
    expect(mock.getUpdates().length).toBe(0);
    expect(mock.getSnapshot()).not.toBeNull();
    awarenessA.destroy();
  });
});

it('replays the same update after a failed journal write without leaking unpersisted state', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const seed = new Y.Doc();
  seed.getMap('meta').set('name', 'seed');
  await room.initRoom({ initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(seed)) });
  const a = Object.assign(createMockSocket(), { close: vi.fn() });
  const b = createMockSocket();
  mock.sockets.push(a, b);
  for (const peer of [a, b]) peer.serializeAttachment({ authed: true, clientClocks: {} });
  const vector = Y.encodeStateVector(seed);
  seed.getMap('meta').set('name', 'edited');
  const enc = encoding.createEncoder();
  syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(seed, vector));
  const packet = asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc)));
  const failure = vi.spyOn(mock.state.storage.sql, 'exec').mockImplementationOnce(() => {
    throw new Error('journal unavailable');
  });
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await room.webSocketMessage(a as unknown as WebSocket, packet);
    expect(report).toHaveBeenCalledWith('Collaboration sync failed', expect.any(Error));
  } finally {
    failure.mockRestore();
    report.mockRestore();
  }
  expect(mock.getUpdates()).toHaveLength(0);
  expect(b.sent).toHaveLength(0);
  expect(a.close).toHaveBeenCalledOnce();
  const reconnected = createMockSocket();
  reconnected.serializeAttachment({ authed: true, clientClocks: {} });
  mock.sockets.splice(0, 1, reconnected);
  await room.webSocketMessage(reconnected as unknown as WebSocket, packet);
  expect(mock.getUpdates()).toHaveLength(1);
  expect(b.sent).toHaveLength(1);
  const restored = new Y.Doc();
  Y.applyUpdate(restored, new Uint8Array(mock.getSnapshot()!.state));
  Y.applyUpdate(restored, new Uint8Array(mock.getUpdates()[0].payload));
  expect(restored.getMap('meta').get('name')).toBe('edited');
  restored.destroy();
  seed.destroy();
});

it('persists and forwards a threshold update before compacting the room snapshot', async () => {
  vi.useFakeTimers();
  const seed = new Y.Doc();
  try {
    const mock = createMockDurableObjectState();
    const room = new CollabRoomDurableObject(mock.state, {});
    seed.getMap('meta').set('name', 'seed');
    await room.initRoom({ initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(seed)) });
    const a = createMockSocket(),
      b = createMockSocket();
    mock.sockets.push(a, b);
    a.serializeAttachment({ authed: true, clientClocks: {} });
    b.serializeAttachment({ authed: true, clientClocks: {} });
    let delta: Uint8Array | undefined;
    seed.on('update', update => {
      delta = update;
    });
    for (let i = 0; i < 100; i++) {
      seed.getMap('meta').set('name', String(i));
      const frame = encoding.createEncoder();
      syncProtocol.writeUpdate(frame, delta!);
      await room.webSocketMessage(a as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(frame))));
    }
    expect(b.sent).toHaveLength(100);
    expect(mock.getUpdates()).toHaveLength(100);
    expect(mock.background).toHaveLength(1);
    await vi.runAllTimersAsync();
    await Promise.all(mock.background);
    expect(mock.getUpdates()).toHaveLength(0);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, new Uint8Array(mock.getSnapshot()!.state));
    expect(restored.getMap('meta').get('name')).toBe('99');
    restored.destroy();
    await room.webSocketClose(a as unknown as WebSocket);
  } finally {
    seed.destroy();
    vi.useRealTimers();
  }
});

it('enforces compact-placement-v1 room routes before accessing the durable object', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const stub = vi.fn(() => room);
  const env = { ALLOWED_ORIGINS: 'http://127.0.0.1:5173', COLLAB_ROOMS: { getByName: stub } } as unknown as Env;
  const call = (path: string, method = 'GET', body?: Record<string, unknown>) =>
    worker.fetch(
      new Request('http://127.0.0.1:5173/api' + path, {
        method,
        headers: { Origin: 'http://127.0.0.1:5173' },
        body: body === undefined ? undefined : JSON.stringify(body)
      }),
      env
    );

  const created = await call('/collab/rooms', 'POST', { password: 'local-fixture' });
  const { roomId, placementProtocol } = (await created.json()) as { roomId: string; placementProtocol: string };
  expect(created.status).toBe(201);
  expect(isPlacementRoomId(roomId)).toBe(true);
  expect(isValidRoomId(roomId)).toBe(false);
  expect(placementProtocol).toBe(COMPACT_PLACEMENT_PROTOCOL);

  stub.mockClear();
  expect((await call('/collab/rooms/placement-v1', 'POST', {})).status).toBe(404);
  expect((await call('/collab/rooms/compact-placement-v1', 'POST', {})).status).toBe(404);
  expect((await call('/collab/rooms/ABCDEFGHIJKL/info', 'GET')).status).toBe(400);
  expect((await call('/collab/rooms/v2.ABCDEFGHIJKL/info', 'GET')).status).toBe(400);
  for (const [action, method] of [
    ['info', 'GET'],
    ['auth', 'POST'],
    ['ws', 'GET']
  ] as const) {
    const denied = await call('/collab/rooms/' + roomId + '/' + action, method);
    expect(denied.status).toBe(426);
    expect(await denied.json()).toEqual({ error: PLACEMENT_UPGRADE_MESSAGE });
    expect((await call('/collab/rooms/' + roomId + '/' + action + '?placement=slots-v1', method)).status).toBe(426);
  }
  expect(stub).not.toHaveBeenCalled();
  expect((await call(collabRoomPath(roomId, 'info'))).status).toBe(200);
});

it.each(['overwrite', 'delete'] as const)('persists a pending %s across a room restart without growing on resend', async operation => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const seed = new Y.Doc();
  const author = new Y.Doc();
  seed.getMap('meta').set('name', 'seed');
  await room.initRoom({ initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(seed)) });
  const makePeer = () => {
    const peer = createMockSocket();
    peer.serializeAttachment({ authed: true, clientClocks: {} });
    mock.sockets.push(peer);
    return peer;
  };
  const a = makePeer(),
    b = makePeer();
  const frame = (update: Uint8Array) => {
    const encoder = encoding.createEncoder();
    syncProtocol.writeUpdate(encoder, update);
    return asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(encoder)));
  };
  author.getMap('layers').set('id', 20);
  const prior = Y.encodeStateAsUpdate(author);
  const vector = Y.encodeStateVector(author);
  if (operation === 'overwrite') author.getMap('layers').set('id', 777);
  else author.getMap('layers').delete('id');
  const dependent = frame(Y.encodeStateAsUpdate(author, vector));
  await room.webSocketMessage(a as unknown as WebSocket, dependent);
  const pending = mock.getPending();
  expect(pending).not.toBeNull();
  for (let i = 0; i < 10; i++) await room.webSocketMessage(a as unknown as WebSocket, dependent);
  expect(mock.getPending()).toBe(pending);
  expect(mock.getUpdates()).toHaveLength(0);
  expect(b.sent).toHaveLength(0);
  // A second tail can mutate the same pendingStructs object in place.
  const nextVector = Y.encodeStateVector(author);
  author.getMap('layers').set('companion', 42);
  await room.webSocketMessage(a as unknown as WebSocket, frame(Y.encodeStateAsUpdate(author, nextVector)));
  expect(mock.getPending()).not.toBe(pending);
  expect(mock.getUpdates()).toHaveLength(0);
  const restarted = new CollabRoomDurableObject(mock.state, {});
  await restarted.webSocketMessage(a as unknown as WebSocket, frame(prior));
  expect(mock.getPending()).toBeNull();
  expect(mock.getUpdates()).toHaveLength(1);
  expect(b.sent).toHaveLength(1);
  const restored = new Y.Doc();
  Y.applyUpdate(restored, new Uint8Array(mock.getSnapshot()!.state));
  Y.applyUpdate(restored, new Uint8Array(mock.getUpdates()[0].payload));
  expect(restored.getMap('layers').get('id')).toBe(operation === 'overwrite' ? 777 : undefined);
  expect(restored.getMap('layers').get('companion')).toBe(42);
  expect(restored.store.pendingStructs).toBeNull();
  expect(restored.store.pendingDs).toBeNull();
  seed.destroy();
  author.destroy();
  restored.destroy();
});

it.each([
  { edits: 48, bytes: 0, compact: false },
  { edits: 49, bytes: 0, compact: true },
  { edits: 1, bytes: 32768, compact: true }
])('bounds idle replay of a large snapshot: $edits edits, $bytes extra bytes', async ({ edits, bytes, compact }) => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const doc = new Y.Doc();
  try {
    doc.getMap('meta').set('asset', 'a'.repeat(270 * 1024));
    await room.initRoom({ initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(doc)) });
    const initial = mock.getSnapshot();
    const peer = createMockSocket();
    peer.serializeAttachment({ authed: true, clientClocks: {} });
    for (let i = 0; i < edits; i++) {
      const vector = Y.encodeStateVector(doc);
      doc.getMap('meta').set('lastEdit', i + ':' + 'x'.repeat(bytes));
      const enc = encoding.createEncoder();
      syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(doc, vector));
      await room.webSocketMessage(peer as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(enc))));
    }
    // An unloaded object must recover the persisted row count and byte budget.
    const reopened = new CollabRoomDurableObject(mock.state, {});
    const sync = encoding.createEncoder();
    syncProtocol.writeSyncStep1(sync, doc);
    await reopened.webSocketMessage(peer as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(sync))));
    await reopened.webSocketClose(peer as unknown as WebSocket);
    expect(mock.getUpdates()).toHaveLength(compact ? 0 : edits);
    expect(mock.getSnapshot() === initial).toBe(!compact);
    const restored = new Y.Doc();
    try {
      Y.applyUpdate(restored, new Uint8Array(mock.getSnapshot()!.state));
      for (const row of mock.getUpdates()) Y.applyUpdate(restored, new Uint8Array(row.payload));
      expect(Y.encodeStateAsUpdate(restored)).toEqual(Y.encodeStateAsUpdate(doc));
    } finally {
      restored.destroy();
    }
  } finally {
    doc.destroy();
  }
});

it.each([
  { message: 'string or blob too big: SQLITE_TOOBIG', sizes: [100, 101], delay: 15_000 },
  { message: 'temporary storage failure: SQLITE_BUSY', sizes: [100, 0], delay: 0 }
])('backs off only oversized maintenance snapshots: $message', async ({ message, sizes, delay }) => {
  vi.useFakeTimers();
  const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
  const seed = new Y.Doc();
  const restored = new Y.Doc();
  try {
    const mock = createMockDurableObjectState();
    const room = new CollabRoomDurableObject(mock.state, {});
    seed.getMap('meta').set('name', 'seed');
    await room.initRoom({ initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(seed)) });
    const initial = mock.getSnapshot();
    const sql = mock.state.storage.sql;
    const exec = sql.exec.bind(sql);
    let fail = true;
    const insert = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
      if (query.startsWith('INSERT INTO y_snapshots') && fail) {
        fail = false;
        throw new Error(message);
      }
      return exec(query, ...bindings);
    });
    const peer = createMockSocket() as unknown as WebSocket;
    peer.serializeAttachment({ authed: true, clientClocks: {} });
    const edit = async (i: number) => {
      const stateVector = Y.encodeStateVector(seed);
      seed.getMap('meta').set('name', String(i));
      const frame = encoding.createEncoder();
      syncProtocol.writeUpdate(frame, Y.encodeStateAsUpdate(seed, stateVector));
      await room.webSocketMessage(peer, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(frame))));
    };
    for (let i = 0; i < 100; i++) await edit(i);
    await vi.runAllTimersAsync();
    expect(mock.getUpdates()).toHaveLength(sizes[0]);
    expect(mock.getSnapshot()).toEqual(initial);
    expect(logger).toHaveBeenCalledOnce();
    await edit(100);
    await vi.runAllTimersAsync();
    expect(mock.getUpdates()).toHaveLength(sizes[1]);
    if (delay) {
      expect(mock.background).toHaveLength(1);
      await room.webSocketClose(peer);
      expect(mock.getUpdates()).toHaveLength(101);
      vi.setSystemTime(Date.now() + delay);
      await edit(101);
      await vi.runAllTimersAsync();
      expect(mock.background).toHaveLength(2);
    }
    expect(mock.getUpdates()).toHaveLength(0);
    expect(logger).toHaveBeenCalledOnce();
    Y.applyUpdate(restored, new Uint8Array(mock.getSnapshot()!.state));
    expect(Y.encodeStateAsUpdate(restored)).toEqual(Y.encodeStateAsUpdate(seed));
    insert.mockRestore();
  } finally {
    logger.mockRestore();
    seed.destroy();
    restored.destroy();
    vi.useRealTimers();
  }
});

it.each(['decode', 'snapshot', 'token'] as const)('does not create a room if initialization fails at %s, and can retry in place', async phase => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const seed = new Y.Doc();
  const restored = new Y.Doc();
  try {
    seed.getMap('meta').set('name', 'not committed');
    const abandoned = Y.encodeStateAsUpdate(seed);
    const sql = mock.state.storage.sql;
    const exec = sql.exec.bind(sql);
    const spy = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
      if ((phase === 'snapshot' && query.startsWith('INSERT INTO y_snapshots')) || (phase === 'token' && query.startsWith('INSERT INTO room_tokens'))) {
        throw new Error('fixture write failed');
      }
      return exec(query, ...bindings);
    });
    try {
      const initialStateBase64 = bytesToBase64(phase === 'decode' ? Uint8Array.of(1) : abandoned);
      await expect(room.initRoom({ password: 'not saved', initialStateBase64 })).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(await room.getRoomInfo()).toMatchObject({ exists: false });
    expect(mock.getSnapshot()).toBeNull();
    expect(mock.getTokenCount()).toBe(0);
    const good = Y.encodeStateAsUpdate(restored);
    await expect(room.initRoom({ initialStateBase64: bytesToBase64(good) })).resolves.toMatchObject({
      hasPassword: false
    });
    expect(mock.getTokenCount()).toBe(1);
    expect(mock.getSnapshot()?.state).toEqual(good.buffer);
    expect((await room.getRoomInfo()).exists).toBe(true);
  } finally {
    seed.destroy();
    restored.destroy();
  }
});

it('preserves a password room and its previous snapshot on failed reinitialization', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const seed = new Y.Doc();
  try {
    seed.getMap('meta').set('name', 'existing');
    const initial = Y.encodeStateAsUpdate(seed);
    await room.initRoom({ password: 'existing password', initialStateBase64: bytesToBase64(initial) });
    const sql = mock.state.storage.sql;
    const exec = sql.exec.bind(sql);
    const spy = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
      if (query.startsWith('INSERT INTO room_tokens')) throw new Error('fixture write failed');
      return exec(query, ...bindings);
    });
    try {
      seed.getMap('meta').set('name', 'abandoned');
      await expect(room.initRoom({ initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(seed)) })).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(mock.getTokenCount()).toBe(1);
    expect(mock.getSnapshot()?.state).toEqual(initial.buffer);
    expect(await room.authenticate('existing password')).toMatchObject({ ok: true });
    const empty = new Y.Doc();
    try {
      await room.initRoom({ initialStateBase64: bytesToBase64(Y.encodeStateAsUpdate(empty)) });
      expect(mock.getSnapshot()?.state).toEqual(initial.buffer);
    } finally {
      empty.destroy();
    }
  } finally {
    seed.destroy();
  }
});

it('reuses the committed metadata when two password initializations overlap', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const [a, b] = await Promise.all([room.initRoom({ password: 'first password' }), room.initRoom({ password: 'second password' })]);
  expect(a.hasPassword && b.hasPassword).toBe(true);
  expect(mock.getTokenCount()).toBe(2);
  const results = await Promise.all([room.authenticate('first password'), room.authenticate('second password')]);
  expect(results.filter(result => result.ok)).toHaveLength(1);
});

it('falls back only after a size rejection, and rolls back all snapshot parts and auth on a failed tail write', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const seed = new Y.Doc();
  const cold = new Y.Doc();
  try {
    seed.transact(() => {
      const rows = seed.getMap('rows');
      for (let i = 0; i < 3100; i++) rows.set(String(i), 'x'.repeat(800));
    });
    const original = Y.encodeStateAsUpdate(seed);
    const initialStateBase64 = bytesToBase64(original);
    const sql = mock.state.storage.sql;
    const exec = sql.exec.bind(sql);
    let tailWrites = 0;
    let failTail = true;
    const spy = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
      if (query.startsWith('INSERT INTO y_snapshots') && (bindings[0] as Uint8Array).byteLength > 2 * 1024 * 1024) {
        throw new Error('string or blob too big: SQLITE_TOOBIG');
      }
      if (query.startsWith('INSERT INTO y_updates') && ++tailWrites === 2 && failTail) {
        throw new Error('fixture tail write failed');
      }
      return exec(query, ...bindings);
    });
    try {
      await expect(room.initRoom({ password: 'kept on success', initialStateBase64 })).rejects.toThrow('fixture tail write failed');
      expect((await room.getRoomInfo()).exists).toBe(false);
      expect(mock.getSnapshot()).toBeNull();
      expect(mock.getUpdates()).toHaveLength(0);
      expect(mock.getTokenCount()).toBe(0);

      failTail = false;
      await expect(room.initRoom({ password: 'kept on success', initialStateBase64 })).resolves.toMatchObject({
        hasPassword: true
      });
      expect(mock.getTokenCount()).toBe(1);
      expect(mock.getUpdates().length).toBeGreaterThan(1);
      Y.applyUpdate(cold, new Uint8Array(mock.getSnapshot()!.state));
      for (const update of mock.getUpdates()) Y.applyUpdate(cold, new Uint8Array(update.payload));
      expect(Buffer.compare(Y.encodeStateAsUpdate(cold), original)).toBe(0);
      expect(await room.authenticate('kept on success')).toMatchObject({ ok: true });
    } finally {
      spy.mockRestore();
    }
  } finally {
    seed.destroy();
    cold.destroy();
  }
}, 15_000);

it('compacts large rooms atomically on close, keeps split rows ordered, and can later shrink to one row', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const author = new Y.Doc();
  const restored = new Y.Doc();
  const socket = createMockSocket() as unknown as WebSocket;
  socket.serializeAttachment({ authed: true, clientClocks: {} });
  const send = async (target: CollabRoomDurableObject, kind: 'edit' | 'sync', data: Uint8Array) => {
    const frame = encoding.createEncoder();
    if (kind === 'edit') syncProtocol.writeUpdate(frame, data);
    else syncProtocol.writeSyncStep1(frame, author);
    await target.webSocketMessage(socket, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(frame))));
  };
  const add = (offset: number, count: number) =>
    author.transact(() => {
      const rows = author.getMap('rows');
      for (let i = offset; i < offset + count; i++) rows.set(String(i), 'x'.repeat(780));
    });
  const sql = mock.state.storage.sql;
  const exec = sql.exec.bind(sql);
  let fault = true;
  const spy = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
    if (query.startsWith('INSERT INTO y_snapshots') && (bindings[0] as Uint8Array).byteLength > 2 * 1024 * 1024) {
      throw new Error('string or blob too big: SQLITE_TOOBIG');
    }
    if (fault && query.startsWith('INSERT INTO y_updates') && bindings[2] === -1) {
      throw new Error('fixture maintenance tail write failed');
    }
    return exec(query, ...bindings);
  });
  try {
    add(0, 1600);
    const initial = Y.encodeStateAsUpdate(author);
    await room.initRoom({ initialStateBase64: bytesToBase64(initial) });
    const vector = Y.encodeStateVector(author);
    add(1600, 1400);
    const update = Y.encodeStateAsUpdate(author, vector);
    await send(room, 'edit', update);
    await expect(room.webSocketClose(socket)).rejects.toThrow('fixture maintenance tail write failed');
    expect(Buffer.compare(new Uint8Array(mock.getSnapshot()!.state), initial)).toBe(0);
    expect(mock.getUpdates()).toHaveLength(1);
    expect(Buffer.compare(new Uint8Array(mock.getUpdates()[0].payload), update)).toBe(0);

    fault = false;
    await room.webSocketClose(socket);
    expect(mock.getUpdates().length).toBeGreaterThan(1);
    expect(mock.getUpdates().every((row, index, rows) => row.seq === index - rows.length)).toBe(true);
    Y.applyUpdate(restored, new Uint8Array(mock.getSnapshot()!.state));
    for (const row of mock.getUpdates()) Y.applyUpdate(restored, new Uint8Array(row.payload));
    expect(Buffer.compare(Y.encodeStateAsUpdate(restored), Y.encodeStateAsUpdate(author))).toBe(0);

    const cold = new CollabRoomDurableObject(mock.state, {});
    const beforeQuietClose = spy.mock.calls.filter(([q]) => q.startsWith('INSERT INTO y_snapshots')).length;
    await send(cold, 'sync', new Uint8Array());
    await cold.webSocketClose(socket);
    expect(spy.mock.calls.filter(([q]) => q.startsWith('INSERT INTO y_snapshots'))).toHaveLength(beforeQuietClose);

    const latest = Y.encodeStateVector(author);
    author.transact(() => {
      for (let i = 1600; i < 3000; i++) author.getMap('rows').delete(String(i));
      author.getMap('meta').set('changed', 's'.repeat(40_000));
    });
    await send(cold, 'edit', Y.encodeStateAsUpdate(author, latest));
    expect(mock.getUpdates().at(-1)!.seq).toBeGreaterThan(0);
    await cold.webSocketClose(socket);
    expect(mock.getUpdates()).toHaveLength(0);
    expect(Buffer.compare(new Uint8Array(mock.getSnapshot()!.state), Y.encodeStateAsUpdate(author))).toBe(0);
  } finally {
    spy.mockRestore();
    author.destroy();
    restored.destroy();
  }
}, 15_000);

it('keeps the previous room if a large edit cannot all be written, then persists and relays the retry', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const author = new Y.Doc();
  const joined = new Y.Doc();
  author.getMap('rows').set('starting', 'prior');
  const seed = Y.encodeStateAsUpdate(author);
  await room.initRoom({ initialStateBase64: bytesToBase64(seed) });
  const a = Object.assign(createMockSocket(), { close: vi.fn() });
  const b = createMockSocket();
  mock.sockets.push(a, b);
  for (const socket of [a, b]) socket.serializeAttachment({ authed: true, clientClocks: {} });
  const frameFor = (update: Uint8Array) => {
    const encoder = encoding.createEncoder();
    syncProtocol.writeUpdate(encoder, update);
    return asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(encoder)));
  };
  const oldVector = Y.encodeStateVector(author);
  author.getMap('rows').set('startup edit', 'preserved');
  await room.webSocketMessage(a as unknown as WebSocket, frameFor(Y.encodeStateAsUpdate(author, oldVector)));
  expect(mock.getUpdates()).toHaveLength(1);
  const vector = Y.encodeStateVector(author);
  author.transact(() => {
    for (let i = 0; i < 3100; i++) author.getMap('rows').set('layer-' + i, 'ordinary layer '.repeat(63));
  });
  const delta = Y.encodeStateAsUpdate(author, vector);
  const packet = frameFor(delta);
  const sql = mock.state.storage.sql;
  const exec = sql.exec.bind(sql);
  let failTail = true;
  const spy = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
    if (
      (query.startsWith('INSERT INTO y_snapshots') || query.startsWith('INSERT INTO y_updates')) &&
      (bindings[0] as Uint8Array).byteLength > 2 * 1024 * 1024
    ) {
      throw new Error('string or blob too big: SQLITE_TOOBIG');
    }
    if (failTail && query.startsWith('INSERT INTO y_updates') && Number(bindings[2]) < 0) {
      throw new Error('fixture tail persistence failed');
    }
    return exec(query, ...bindings);
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await room.webSocketMessage(a as unknown as WebSocket, packet);
    expect(a.close).toHaveBeenCalledWith(1011, 'Room sync failed');
    expect(b.sent).toHaveLength(1);
    expect(mock.getUpdates()).toHaveLength(1);
    expect(new Uint8Array(mock.getSnapshot()!.state)).toEqual(seed);

    failTail = false;
    const reconnected = Object.assign(createMockSocket(), { close: vi.fn() });
    reconnected.serializeAttachment({ authed: true, clientClocks: {} });
    mock.sockets.splice(0, 1, reconnected);
    await room.webSocketMessage(reconnected as unknown as WebSocket, packet);
    expect(reconnected.close).not.toHaveBeenCalled();
    expect(b.sent).toHaveLength(2);
    expect(mock.getUpdates().length).toBeGreaterThan(1);
    expect(mock.getUpdates().every(row => row.seq < 0)).toBe(true);
    Y.applyUpdate(joined, new Uint8Array(mock.getSnapshot()!.state));
    for (const row of mock.getUpdates()) Y.applyUpdate(joined, new Uint8Array(row.payload));
    expect(Buffer.compare(Y.encodeStateAsUpdate(joined), Y.encodeStateAsUpdate(author))).toBe(0);
  } finally {
    spy.mockRestore();
    error.mockRestore();
    for (const doc of [author, joined]) doc.destroy();
  }
}, 15_000);

it.each([false, true])(
  'persists oversized pending imports atomically before missing dependencies arrive (partial edit: %s)',
  async partial => {
    const mock = createMockDurableObjectState();
    const author = new Y.Doc();
    const remaining = new Y.Doc();
    const restored = new Y.Doc();
    const a = Object.assign(createMockSocket(), { close: vi.fn() });
    const b = createMockSocket();
    for (const peer of [a, b]) peer.serializeAttachment({ authed: true, clientClocks: {} });
    mock.sockets.push(a, b);
    const send = async (room: CollabRoomDurableObject, update: Uint8Array) => {
      const encoder = encoding.createEncoder();
      syncProtocol.writeUpdate(encoder, update);
      await room.webSocketMessage(a as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(encoder))));
    };
    const recover = (doc: Y.Doc) => {
      Y.applyUpdate(doc, new Uint8Array(mock.getSnapshot()!.state));
      for (const row of mock.getUpdates()) Y.applyUpdate(doc, new Uint8Array(row.payload));
    };
    const room = new CollabRoomDurableObject(mock.state, {});
    author.getMap('rows').set('root', 'prior');
    const initial = Y.encodeStateAsUpdate(author);
    await room.initRoom({ initialStateBase64: bytesToBase64(initial) });
    const firstVector = Y.encodeStateVector(author);
    author.getMap('meta').set('name', 'missing predecessor');
    const predecessor = Y.encodeStateAsUpdate(author, firstVector);
    const secondVector = Y.encodeStateVector(author);
    author.transact(() => {
      for (let i = 0; i < 3100; i++) author.getMap('rows').set('layer-' + i, 'ordinary layer '.repeat(65));
      if (partial) author.getMap('rows').delete('root');
    });
    const tail = Y.encodeStateAsUpdate(author, secondVector);
    Y.applyUpdate(remaining, initial);
    Y.applyUpdate(remaining, tail);
    expect(remaining.store.pendingStructs!.update.byteLength).toBeGreaterThan(2 * 1024 * 1024);

    const sql = mock.state.storage.sql;
    const exec = sql.exec.bind(sql);
    let failTail = true;
    let writes = 0;
    const spy = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
      if (query.startsWith('INSERT INTO y_snapshots') || query.startsWith('INSERT INTO y_updates') || query.startsWith('INSERT INTO y_pending')) {
        writes++;
        if ((bindings[0] as Uint8Array).byteLength > 2 * 1024 * 1024) throw new Error('string or blob too big: SQLITE_TOOBIG');
      }
      if (failTail && query.startsWith('INSERT INTO y_updates') && Number(bindings[2]) < 0) {
        throw new Error('fixture pending split failed');
      }
      return exec(query, ...bindings);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await send(room, tail);
      expect(a.close).toHaveBeenCalledWith(1011, 'Room sync failed');
      expect(mock.getUpdates()).toHaveLength(0);
      expect(mock.getPending()).toBeNull();
      expect(new Uint8Array(mock.getSnapshot()!.state)).toEqual(initial);
      expect(b.sent).toHaveLength(0);

      failTail = false;
      await send(room, tail);
      expect(a.close).toHaveBeenCalledOnce();
      expect(mock.getUpdates().length).toBeGreaterThan(0);
      expect(mock.getUpdates().every(row => row.seq < 0)).toBe(true);
      expect(mock.getPending()).toBeNull();
      expect(b.sent).toHaveLength(partial ? 1 : 0);
      const persistedWrites = writes;
      for (let i = 0; i < 3; i++) await send(room, tail);
      expect(writes).toBe(persistedWrites);

      // Small additional pending-only updates should append normal V1
      // journal rows, not rewrite the already-durable multi-megabyte state.
      const snapshot = mock.getSnapshot();
      const vector = Y.encodeStateVector(author);
      author.getMap('meta').set('extra', 'next pending edit');
      const extra = Y.encodeStateAsUpdate(author, vector);
      await send(room, extra);
      expect(mock.getSnapshot()).toEqual(snapshot);
      expect(mock.getUpdates().filter(row => row.seq > 0)).toHaveLength(1);
      expect(new Uint8Array(mock.getUpdates().at(-1)!.payload)).toEqual(extra);
      const afterExtraWrites = writes;
      await send(room, extra);
      expect(writes).toBe(afterExtraWrites);
      expect(b.sent).toHaveLength(partial ? 1 : 0);

      const restarted = new CollabRoomDurableObject(mock.state, {});
      await send(restarted, predecessor);
      expect(a.close).toHaveBeenCalledOnce();
      recover(restored);
      expect(restored.store.pendingStructs).toBeNull();
      expect(restored.store.pendingDs).toBeNull();
      expect(Y.encodeStateAsUpdate(restored)).toEqual(Y.encodeStateAsUpdate(author));
      expect(b.sent).toHaveLength(partial ? 2 : 1);
    } finally {
      error.mockRestore();
      spy.mockRestore();
      author.destroy();
      remaining.destroy();
      restored.destroy();
    }
  },
  60_000
);

it.each([
  ['count', false],
  ['bytes', false],
  ['count', true],
  ['bytes', true]
] as const)(
  'bounds the raw pending journal tail by %s and replays a previous pending row (mixed: %s)',
  async (limit, mixed) => {
    const mock = createMockDurableObjectState();
    const author = new Y.Doc(),
      expected = new Y.Doc(),
      restored = new Y.Doc(),
      independent = new Y.Doc();
    let room = new CollabRoomDurableObject(mock.state, {});
    const socket = Object.assign(createMockSocket(), { close: vi.fn() });
    socket.serializeAttachment({ authed: true, clientClocks: {} });
    const witness = createMockSocket();
    witness.serializeAttachment({ authed: true, clientClocks: {} });
    mock.sockets.push(socket, witness);
    const send = async (target: CollabRoomDurableObject, update: Uint8Array) => {
      const encoder = encoding.createEncoder();
      syncProtocol.writeUpdate(encoder, update);
      await target.webSocketMessage(socket as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(encoder))));
    };
    author.getMap('meta').set('name', 'seed');
    const initial = Y.encodeStateAsUpdate(author);
    await room.initRoom({ initialStateBase64: bytesToBase64(initial) });
    let vector = Y.encodeStateVector(author);
    author.getMap('meta').set('missing', 'dependency');
    const predecessor = Y.encodeStateAsUpdate(author, vector);
    vector = Y.encodeStateVector(author);
    author.transact(() => {
      for (let i = 0; i < 1500; i++) author.getMap('rows').set(String(i), 'x'.repeat(900));
    });
    const bulk = Y.encodeStateAsUpdate(author, vector);
    Y.applyUpdate(expected, initial);
    Y.applyUpdate(expected, bulk);
    const size = expected.store.pendingStructs!.update.byteLength;
    expect(size).toBeGreaterThan(1024 * 1024);
    // Reject the next expansion, with the previous large V2 pending row
    // still in SQLite. This models crossing the single-row threshold.
    const maxRow = size + 64;
    const sql = mock.state.storage.sql;
    const run = sql.exec.bind(sql);
    let failRawLength = -1;
    const spy = vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
      if (
        (query.startsWith('INSERT INTO y_snapshots') || query.startsWith('INSERT INTO y_updates') || query.startsWith('INSERT INTO y_pending')) &&
        (bindings[0] as Uint8Array).byteLength > maxRow
      )
        throw new Error('string or blob too big: SQLITE_TOOBIG');
      if (query.startsWith('INSERT INTO y_updates') && bindings[2] === null && (bindings[0] as Uint8Array).byteLength === failRawLength)
        throw new Error('fixture raw journal write failed');
      return run(query, ...bindings);
    });
    try {
      await send(room, bulk);
      const originalPending = mock.getPending();
      expect(originalPending).not.toBeNull();
      const initialSnapshot = mock.getSnapshot();
      const threshold = limit === 'count' ? 48 : 1;
      for (let i = 0; i <= threshold; i++) {
        vector = Y.encodeStateVector(author);
        author.getMap('meta').set('increment-' + i, limit === 'count' ? 'z'.repeat(128) : 'y'.repeat(20_000));
        const tail = Y.encodeStateAsUpdate(author, vector);
        const independentVector = Y.encodeStateVector(independent);
        if (mixed)
          independent.transact(() => {
            independent.getMap('meta').set(`applied-${i}`, 'normal edit');
            if (i > 0) independent.getMap('meta').delete(`applied-${i - 1}`);
          });
        const delta = mixed ? Y.mergeUpdates([tail, Y.encodeStateAsUpdate(independent, independentVector)]) : tail;
        if (mixed && i === 0) {
          const published = witness.sent.length;
          failRawLength = delta.byteLength;
          const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
          try {
            await send(room, delta);
            expect(socket.close).toHaveBeenCalledWith(1011, 'Room sync failed');
            expect(mock.getUpdates()).toHaveLength(0);
            expect(mock.getPending()).toEqual(originalPending);
            expect(mock.getSnapshot()).toEqual(initialSnapshot);
            expect(witness.sent).toHaveLength(published);
            socket.close.mockClear();
          } finally {
            quiet.mockRestore();
            failRawLength = -1;
          }
        }
        await send(room, delta);
        if (i < threshold) {
          expect(mock.getPending()).toEqual(originalPending);
          expect(mock.getSnapshot()).toEqual(initialSnapshot);
          expect(mock.getUpdates().filter(row => row.seq > 0)).toHaveLength(i + 1);
          expect(new Uint8Array(mock.getUpdates().at(-1)!.payload)).toEqual(delta);
          if (i === 0) room = new CollabRoomDurableObject(mock.state, {});
        } else {
          expect(mock.getPending()).toBeNull();
          expect(mock.getSnapshot()).not.toEqual(initialSnapshot);
          expect(mock.getUpdates().every(row => row.seq < 0)).toBe(true);
        }
      }
      expect(socket.close).not.toHaveBeenCalled();
      // After the new split, another small update can be replayed following
      // a cold restart, before the predecessor supplies the missing clocks.
      vector = Y.encodeStateVector(author);
      author.getMap('meta').set('final', 'last pending edit');
      await send(room, Y.encodeStateAsUpdate(author, vector));
      const restarted = new CollabRoomDurableObject(mock.state, {});
      await send(restarted, predecessor);
      expect(socket.close).not.toHaveBeenCalled();
      Y.applyUpdate(restored, new Uint8Array(mock.getSnapshot()!.state));
      for (const row of mock.getUpdates()) Y.applyUpdate(restored, new Uint8Array(row.payload));
      if (mock.getPending()) Y.applyUpdateV2(restored, new Uint8Array(mock.getPending()!));
      Y.applyUpdate(author, Y.encodeStateAsUpdate(independent));
      expect(Y.encodeStateAsUpdate(restored)).toEqual(Y.encodeStateAsUpdate(author));
    } finally {
      spy.mockRestore();
      for (const doc of [author, expected, restored, independent]) doc.destroy();
    }
  },
  60_000
);

it('rejects non-string auth fields cleanly and caps awareness clientClocks per socket', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  await room.initRoom({ password: 'secret' });

  const ws = createMockSocket();
  mock.sockets.push(ws);
  ws.serializeAttachment({ authed: false, clientClocks: {} });

  // Non-string password / token must not throw TypeError or SQLite error
  const badAuthFrame = encodePrefixedFrame(MSG_CONTROL, new TextEncoder().encode(JSON.stringify({ type: 'auth', password: 12345, token: { bad: true } })));
  await room.webSocketMessage(ws as unknown as WebSocket, asBuf(badAuthFrame));
  expect(decodeControlFrame(ws.sent[0].subarray(1))).toEqual({
    type: 'auth-error',
    message: 'Invalid room password'
  });

  // Cap awareness clientClocks per socket so attachment never grows unbounded
  ws.serializeAttachment({ authed: true, clientClocks: {} });
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 50);
  for (let i = 1; i <= 50; i += 1) {
    encoding.writeVarUint(enc, i);
    encoding.writeVarUint(enc, 1);
    encoding.writeVarString(enc, JSON.stringify({ name: `Peer ${i}` }));
  }
  await room.webSocketMessage(ws as unknown as WebSocket, asBuf(encodePrefixedFrame(MSG_AWARENESS, encoding.toUint8Array(enc))));
  const attachment = ws.deserializeAttachment() as { clientClocks: Record<string, number> };
  expect(Object.keys(attachment.clientClocks).length).toBeLessThanOrEqual(32);
});

it('enforces password max length, caps room_tokens, disconnects after repeated failed WS auth, and accepts binary initialState', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});

  await expect(room.initRoom({ password: 'x'.repeat(257) })).rejects.toThrow(/256/);

  const doc = new Y.Doc();
  doc.getMap('meta').set('name', 'Binary Init');
  const initialState = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  const init = await room.initRoom({ password: 'secret', initialState });
  expect(init.hasPassword).toBe(true);
  expect(mock.getSnapshot()).not.toBeNull();

  // Overlong password is rejected without throwing
  await expect(room.authenticate('a'.repeat(257))).resolves.toEqual({ ok: false });

  // Repeated WS auth failures close the socket on the 10th attempt
  const close = vi.fn();
  const ws = Object.assign(createMockSocket(), { close });
  mock.sockets.push(ws);
  ws.serializeAttachment({ authed: false, clientClocks: {} });
  const badPw = encodeControlFrame({ type: 'auth', password: 'wrong' });
  for (let i = 0; i < 10; i += 1) {
    await room.webSocketMessage(ws as unknown as WebSocket, asBuf(badPw));
  }
  expect(close).toHaveBeenCalledWith(1008, 'Too many failed authentication attempts');

  // Token table is bounded to 256 unexpired entries
  const publicMock = createMockDurableObjectState();
  const publicRoom = new CollabRoomDurableObject(publicMock.state, {});
  await publicRoom.initRoom();
  for (let i = 0; i < 270; i += 1) {
    await publicRoom.authenticate('');
  }
  expect(publicMock.getTokenCount()).toBeLessThanOrEqual(256);
});

it('stores SHA-256 hashed tokens, supports revocation, persistent lockout, WS limits, and 3-hour idle alarm cleanup', async () => {
  const mock = createMockDurableObjectState();
  const room = new CollabRoomDurableObject(mock.state, {});
  const created = await room.initRoom({ password: 'secret-password' });
  // Token stored in DB must be hashed, never plaintext
  const storedKeys = (mock.state as unknown as { getStoredTokenKeys(): string[] }).getStoredTokenKeys();
  expect(storedKeys).toHaveLength(1);
  expect(storedKeys[0]).not.toBe(created.authToken);
  expect(storedKeys[0]).toMatch(/^[0-9a-f]{64}$/);

  // Alarm is scheduled ~3 hours in the future
  const alarmAt = (mock.state as unknown as { getAlarmAt(): number | null }).getAlarmAt();
  expect(alarmAt).not.toBeNull();
  expect(alarmAt! - Date.now()).toBeGreaterThan(2.9 * 60 * 60 * 1000);

  // Revoking token invalidates WS auth with that token
  await room.revokeToken(created.authToken);
  const wsRevoked = createMockSocket();
  mock.sockets.push(wsRevoked);
  wsRevoked.serializeAttachment({ authed: false, clientKey: '198.51.100.1', clientClocks: {} });
  await room.webSocketMessage(wsRevoked as unknown as WebSocket, asBuf(encodeControlFrame({ type: 'auth', token: created.authToken })));
  expect(decodeControlFrame(wsRevoked.sent[0].subarray(1))).toMatchObject({ type: 'auth-error' });

  // Persistent lockout triggers after 5 failures and blocks HTTP auth even with correct password
  for (let i = 0; i < 5; i += 1) {
    const res = await room.authenticate('wrong-pass', '198.51.100.2');
    expect(res.ok).toBe(false);
    if (i === 4 && !res.ok) {
      expect(res.retryAfterSeconds).toBeGreaterThanOrEqual(30);
    }
  }
  const lockedAttempt = await room.authenticate('secret-password', '198.51.100.2');
  expect(lockedAttempt.ok).toBe(false);
  if (!lockedAttempt.ok) expect(lockedAttempt.retryAfterSeconds).toBeGreaterThan(0);

  // Oversized control frame (>64KB) closes socket with 1009
  const wsBig = createMockSocket();
  wsBig.serializeAttachment({ authed: true, clientClocks: {} });
  const bigControl = new Uint8Array(70 * 1024);
  bigControl[0] = MSG_CONTROL;
  await room.webSocketMessage(wsBig as unknown as WebSocket, asBuf(bigControl));
  expect(wsBig.closed?.code).toBe(1009);

  // Burst rate limit closes socket with 4009 after >120 frames
  const wsFast = createMockSocket();
  wsFast.serializeAttachment({ authed: true, clientClocks: {} });
  const ping = encodeControlFrame({ type: 'live-batch-ready' });
  for (let i = 0; i < 125; i += 1) {
    await room.webSocketMessage(wsFast as unknown as WebSocket, asBuf(ping));
    if (wsFast.closed) break;
  }
  expect(wsFast.closed?.code).toBe(4009);

  // Alarm does NOT wipe room while a peer is connected
  await room.alarm();
  expect((mock.state as unknown as { wasDeletedAll(): boolean }).wasDeletedAll()).toBe(false);

  // Once all peers disconnect, alarm wipes all room storage
  mock.sockets.length = 0;
  await room.alarm();
  expect((mock.state as unknown as { wasDeletedAll(): boolean }).wasDeletedAll()).toBe(true);
});
