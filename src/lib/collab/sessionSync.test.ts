import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as sync from 'y-protocols/sync';
import { makeRoleDocument } from '../../test/roleFixtures';
import { CollabSessionEngine } from './collabSession';
import { isYDocInitialized, replaceYDocFromRole } from './roleYjsSchema';
import * as cache from './roomCacheWriter';

it.each(['idle', 'closed'])('retries a failed cache write when the session is %s', async phase => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('BroadcastChannel', undefined);
  const seed = new Y.Doc();
  replaceYDocFromRole(seed, makeRoleDocument({ name: 'before' }));
  const snapshot = Y.encodeStateAsUpdate(seed);
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(snapshot);
  let fail!: (saved: boolean) => void;
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate')
    .mockImplementationOnce(() => new Promise(resolve => { fail = resolve; }))
    .mockResolvedValue(true);
  const engine = new CollabSessionEngine({
    roomId: 'retry-' + phase, transportMode: 'local',
    profile: { name: 'Alice', color: '#ff0000' },
    callbacks: { onStatusChange: vi.fn(), onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const before = engine.committedRole();
    expect(engine.applyLocalDiff(before, { ...before, name: 'saved' })).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledTimes(1);
    if (phase === 'closed') engine.destroy();
    fail(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(write).toHaveBeenCalledTimes(2);
    Y.applyUpdate(seed, write.mock.calls[1][1]);
    expect(seed.getMap('meta').get('name')).toBe('saved');
  } finally {
    engine.destroy();
    seed.destroy();
    restore.mockRestore();
    write.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('reschedules an idle cache after both initial write attempts fail', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('BroadcastChannel', undefined);
  const seed = new Y.Doc();
  replaceYDocFromRole(seed, makeRoleDocument({ name: 'before' }));
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(Y.encodeStateAsUpdate(seed));
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate')
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false)
    .mockResolvedValue(true);
  const engine = new CollabSessionEngine({
    roomId: 'idle-cache-recovery', transportMode: 'local',
    profile: { name: 'Alice', color: '#ff0000' },
    callbacks: { onStatusChange: vi.fn(), onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const before = engine.committedRole();
    expect(engine.applyLocalDiff(before, { ...before, name: 'saved while idle' })).toBe(true);
    await vi.advanceTimersByTimeAsync(900);
    expect(write).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(write).toHaveBeenCalledTimes(3);
    Y.applyUpdate(seed, write.mock.calls[2][1]);
    expect(seed.getMap('meta').get('name')).toBe('saved while idle');
  } finally {
    engine.destroy();
    seed.destroy();
    restore.mockRestore();
    write.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('restores in-flight edits on immediate rejoin without leaking them to another room', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('BroadcastChannel', undefined);
  const seed = new Y.Doc();
  replaceYDocFromRole(seed, makeRoleDocument({ name: 'before' }));
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(Y.encodeStateAsUpdate(seed));
  const finish: Array<(ok: boolean) => void> = [];
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate')
    .mockImplementation(() => new Promise(resolve => finish.push(resolve)));
  const sessions: CollabSessionEngine[] = [];
  const join = async (roomId: string) => {
    const session = new CollabSessionEngine({
      roomId, transportMode: 'local', profile: { name: 'Alice', color: '#ff0000' },
      callbacks: { onStatusChange: vi.fn(), onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
    });
    sessions.push(session);
    await vi.advanceTimersByTimeAsync(0);
    return session;
  };
  try {
    const first = await join('rapid');
    const role = first.committedRole();
    first.applyLocalDiff(role, { ...role, name: 'first' });
    await vi.advanceTimersByTimeAsync(500);
    finish[0](false);
    await vi.advanceTimersByTimeAsync(0);
    const second = first.committedRole();
    first.applyLocalDiff(second, { ...second, name: 'last' });
    first.destroy();
    expect(write).toHaveBeenCalledTimes(2);
    expect((await join('other')).committedRole().name).toBe('before');
    expect((await join('rapid')).committedRole().name).toBe('last');
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledTimes(3);
    finish[2](true);
    finish[1](true);
    await vi.advanceTimersByTimeAsync(0);
    // Once both saves finish the store is authoritative again.
    expect((await join('rapid')).committedRole().name).toBe('before');
  } finally {
    sessions.forEach(session => session.destroy());
    finish.forEach(resolve => resolve(true));
    await vi.advanceTimersByTimeAsync(500);
    finish.forEach(resolve => resolve(true));
    seed.destroy();
    restore.mockRestore();
    write.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('reports a damaged local snapshot without enabling edits or overwriting the cache', async () => {
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValueOnce(Uint8Array.of(255));
  const status = vi.fn();
  const engine = new CollabSessionEngine({
    roomId: 'bad-snapshot', transportMode: 'local', fallbackRole: makeRoleDocument(),
    profile: { name: 'Alice', color: '#ff0000' },
    callbacks: { onStatusChange: status, onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
  });
  try {
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith('error', expect.any(String), false));
    expect(engine.canEdit()).toBe(false);
    expect(engine.isSynced()).toBe(false);
    expect(isYDocInitialized(engine.doc)).toBe(false);
  } finally {
    engine.destroy();
    restore.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('backs off until sync and stops reconnecting on a damaged local journal', async () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn(() => this.onclose());
    onopen!: () => void;
    onclose!: () => void;
    onmessage!: (event: { data: ArrayBuffer }) => void;
    constructor() { sockets.push(this); }
  }
  vi.stubGlobal('WebSocket', Socket);
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockRejectedValue(new Error('bad journal'));
  const status = vi.fn();
  const engine = new CollabSessionEngine({
    roomId: 'broken-cache', transportMode: 'websocket', authToken: 'test',
    profile: { name: 'Alice', color: '#ff0000' },
    callbacks: { onStatusChange: status, onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
  });
  try {
    for (const delay of [1000, 2000]) {
      const count = sockets.length;
      const current = sockets[count - 1];
      current.onopen();
      current.close();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sockets).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(count + 1);
    }
    sockets[2].onopen();
    const auth = Uint8Array.of(2, ...new TextEncoder().encode('{"type":"auth-ok","hasPassword":false}'));
    sockets[2].onmessage({ data: auth.buffer });
    await vi.advanceTimersByTimeAsync(30000);
    expect(sockets).toHaveLength(3);
    expect(status).toHaveBeenLastCalledWith('error', 'Cannot restore local room data', false);
    expect(engine.canEdit()).toBe(false);
  } finally {
    engine.destroy();
    restore.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('waits for initial state, accepts one handshake per socket and preserves offline edits', async () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    onmessage!: (event: { data: ArrayBuffer }) => void;
    onclose!: () => void;
    constructor() { sockets.push(this); }
    async receive(frame: Uint8Array) {
      this.onmessage({ data: frame.slice().buffer });
      await vi.advanceTimersByTimeAsync(0);
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  const server = new Y.Doc();
  const stale = makeRoleDocument({ name: 'unrelated' });
  replaceYDocFromRole(server, makeRoleDocument({ name: 'shared' }));
  const status = vi.fn();
  const engine = new CollabSessionEngine({
    roomId: 'sync-test', transportMode: 'websocket', authToken: 'test',
    profile: { name: 'Alice', color: '#ff0000' },
    callbacks: { onStatusChange: status, onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
  });
  try {
    const auth = Uint8Array.of(2, ...new TextEncoder().encode('{"type":"auth-ok","hasPassword":false}'));
    const socket = sockets[0];
    await socket.receive(auth);
    await socket.receive(auth);
    expect(socket.send.mock.calls.filter(([frame]) => frame[0] === 0 && frame[1] === 0)).toHaveLength(1);
    expect(engine.isSynced()).toBe(false);
    expect(engine.canEdit()).toBe(false);
    expect(engine.applyLocalDiff(stale, { ...stale, name: 'early' })).toBe(false);
    engine.replaceFromRole(stale);
    expect(isYDocInitialized(engine.doc)).toBe(false);
    await socket.receive(Uint8Array.of(0, 1, 2, 0, 0));
    expect(status).toHaveBeenLastCalledWith('error', expect.any(String), false);
    expect(engine.canEdit()).toBe(false);
    const reply = encoding.createEncoder();
    encoding.writeVarUint(reply, 0);
    sync.writeSyncStep2(reply, server);
    await socket.receive(encoding.toUint8Array(reply));
    expect(engine.isSynced()).toBe(true);
    expect(engine.committedRole().name).toBe('shared');
    socket.onclose();
    expect(engine.isSynced()).toBe(false);
    const before = engine.committedRole();
    expect(engine.applyLocalDiff(before, { ...before, name: 'offline' })).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await sockets[1].receive(auth);
    await sockets[1].receive(encoding.toUint8Array(reply));
    expect(engine.committedRole().name).toBe('offline');
    expect(status.mock.calls.filter(([state]) => state === 'connected')).toHaveLength(2);
    engine.suspendForPageCache();
    expect(engine.canEdit()).toBe(false);
    engine.resumeFromPageCache();
    await sockets[2].receive(auth);
    await sockets[2].receive(encoding.toUint8Array(reply));
    // The old transport may deliver its close event after the new handshake.
    sockets[1].onclose();
    expect(engine.isSynced()).toBe(true);
    expect(engine.committedRole().name).toBe('offline');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(3);
    engine.destroy();
    expect(engine.isSynced()).toBe(false);
  } finally {
    engine.destroy();
    server.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('restores live transform previews after a local room returns from page cache', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  const channels: Channel[] = [];
  class Channel {
    postMessage = vi.fn();
    close = vi.fn();
    constructor() { channels.push(this); }
  }
  vi.stubGlobal('BroadcastChannel', Channel);
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(null);
  const engine = new CollabSessionEngine({
    roomId: 'local-page-cache-motion', transportMode: 'local', fallbackRole: makeRoleDocument(),
    profile: { name: 'Alice', color: '#ff0000' },
    callbacks: { onStatusChange: vi.fn(), onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.awareness.getLocalState()?.live).toBe(1);
    engine.suspendForPageCache();
    engine.resumeFromPageCache();
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.isSynced()).toBe(true);
    expect(engine.awareness.getLocalState()?.live).toBe(1);
    engine.setLocalTransformPreview({ dragId: 'inspector', dx: 2, dy: 0, items: [{ id: 'd1', x: 0, y: 0 }] });
    expect(channels[1].postMessage.mock.calls.some(([frame]) => frame[0] === 3)).toBe(true);
  } finally {
    engine.destroy();
    restore.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('does not advertise a local room when its initial snapshot cannot be saved', async () => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { setItem });
  vi.stubGlobal('indexedDB', {
    open() { throw new DOMException('Storage unavailable', 'QuotaExceededError'); }
  });
  try {
    const { createCollabRoomOnServer } = await import('./collabSession');
    await expect(createCollabRoomOnServer(makeRoleDocument(), { transportMode: 'local' }))
      .rejects.toThrow('Cannot save local room data');
    expect(setItem).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
