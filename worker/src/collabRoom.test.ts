import { describe, expect, it, vi } from 'vitest';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';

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
  MSG_LIVE,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_SYNC
} from '../../src/lib/collab/collabFrameProtocol';
import {
  generateRoomId,
  generateSaltHex,
  hashRoomPassword,
  isValidRoomId,
  verifyRoomPassword
} from './collabProtocol';
import { CollabRoomDurableObject } from './collabRoom';

interface MockSocket {
  sent: Uint8Array[];
  attachment: unknown;
  send(data: ArrayBuffer | Uint8Array | string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

function createMockSocket(): MockSocket {
  return {
    sent: [],
    attachment: null,
    send(data) {
      const bytes = typeof data === 'string'
        ? new TextEncoder().encode(data)
        : data instanceof Uint8Array
          ? new Uint8Array(data)
          : new Uint8Array(data);
      this.sent.push(bytes);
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
  let meta: { password_salt: string | null; password_hash: string | null; created_at: number; updated_at: number } | null = null;
  let snapshot: { state: ArrayBuffer; updated_at: number } | null = null;
  let updates: Array<{ seq: number; payload: ArrayBuffer; created_at: number }> = [];
  let seq = 0;
  const tokens = new Map<string, number>();
  const sockets: MockSocket[] = [];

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
          meta = { password_salt: null, password_hash: null, created_at: bindings[0] as number, updated_at: bindings[1] as number };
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
        for (const [k, exp] of tokens.entries()) {
          if (exp < now) tokens.delete(k);
        }
      } else if (q.startsWith('DELETE FROM room_tokens WHERE token')) {
        tokens.delete(bindings[0] as string);
      } else if (q.startsWith('INSERT INTO room_tokens')) {
        tokens.set(bindings[0] as string, bindings[1] as number);
      } else if (q.startsWith('SELECT expires_at FROM room_tokens')) {
        const exp = tokens.get(bindings[0] as string);
        rows = exp !== undefined ? [{ expires_at: exp }] : [];
      } else if (q.startsWith('SELECT state FROM y_snapshots')) {
        rows = snapshot ? [{ state: snapshot.state }] : [];
      } else if (q.startsWith('INSERT INTO y_snapshots')) {
        const raw = bindings[0] as Uint8Array;
        snapshot = { state: raw.slice().buffer, updated_at: bindings[1] as number };
      } else if (q.startsWith('SELECT payload FROM y_updates')) {
        rows = updates.map((u) => ({ payload: u.payload }));
      } else if (q.startsWith('INSERT INTO y_updates')) {
        const raw = bindings[0] as Uint8Array;
        seq += 1;
        updates.push({ seq, payload: raw.slice().buffer, created_at: bindings[1] as number });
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
    waitUntil(promise: Promise<unknown>) { background.push(promise); },
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        return fn();
      }
    },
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
    expect(decodeControlFrame(wsA.sent[0].subarray(1))).toEqual({ type: 'auth-ok', live: 1, liveBatch: true, hasPassword: true });
    expect(wsA.sent[1][0]).toBe(MSG_SYNC); // Sync Step 1

    await room.webSocketMessage(wsB as unknown as WebSocket, asBuf(encodeControlFrame({ type: 'auth', token: authedB.authToken })));
    expect(await room.getRoomInfo()).toMatchObject({ peerCount: 2 });

    // Peer A sends a Yjs update -> persisted to SQLite & broadcast to Peer B
    const clientDocA = new Y.Doc();
    Y.applyUpdate(clientDocA, Y.encodeStateAsUpdate(seedDoc));
    const updateChunks: Uint8Array[] = [];
    clientDocA.on('update', (u) => updateChunks.push(u));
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
    expect(wsB.sent.some((frame) => frame[0] === MSG_AWARENESS)).toBe(true);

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
    const a = createMockSocket(), b = createMockSocket();
    mock.sockets.push(a, b);
    a.serializeAttachment({ authed: true, clientClocks: {} });
    b.serializeAttachment({ authed: true, clientClocks: {} });
    let delta: Uint8Array | undefined;
    seed.on('update', update => { delta = update; });
    for (let i = 0; i < 100; i++) {
      seed.getMap('meta').set('name', String(i));
      const frame = encoding.createEncoder();
      syncProtocol.writeUpdate(frame, delta!);
      await room.webSocketMessage(a as unknown as WebSocket,
        asBuf(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(frame))));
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
