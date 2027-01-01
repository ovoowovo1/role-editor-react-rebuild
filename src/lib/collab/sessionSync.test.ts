import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { expect, it, vi } from 'vitest';
import * as sync from 'y-protocols/sync';
import * as Y from 'yjs';
import { makeRoleDocument } from '../../test/roleFixtures';
import { encodeControlFrame } from './collabFrameProtocol';
import { CollabSessionEngine } from './collabSession';
import { COMPACT_PLACEMENT_PROTOCOL, PLACEMENT_UPGRADE_MESSAGE } from './placementRoomProtocol';
import { hasCompactPlacementMode, hasPlacementMode } from './rolePlacementSlots';
import { isYDocInitialized, replaceYDocFromRole, yDocToRoleDocument } from './roleYjsSchema';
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
  const write = vi
    .spyOn(cache, 'writeCollabRoomUpdate')
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          fail = resolve;
        })
    )
    .mockResolvedValue(true);
  const engine = new CollabSessionEngine({
    roomId: 'retry-' + phase,
    transportMode: 'local',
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
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
  const engine = new CollabSessionEngine({
    roomId: 'idle-cache-recovery',
    transportMode: 'local',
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
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockImplementation(() => new Promise(resolve => finish.push(resolve)));
  const sessions: CollabSessionEngine[] = [];
  const join = async (roomId: string) => {
    const session = new CollabSessionEngine({
      roomId,
      transportMode: 'local',
      profile: { name: 'Alice', color: '#ff0000' },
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
    for (const session of sessions) session.destroy();
    for (const resolve of finish) resolve(true);
    await vi.advanceTimersByTimeAsync(500);
    for (const resolve of finish) resolve(true);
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
    roomId: 'bad-snapshot',
    transportMode: 'local',
    fallbackRole: makeRoleDocument(),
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
    constructor() {
      sockets.push(this);
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockRejectedValue(new Error('bad journal'));
  const status = vi.fn();
  const engine = new CollabSessionEngine({
    roomId: 'v3.BROKENCACHE1',
    transportMode: 'websocket',
    authToken: 'test',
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
    sockets[2].close();
    engine.retryPendingConnection();
    engine.retryPendingConnection();
    expect(sockets).toHaveLength(4);
    sockets[3].onopen();
    const auth = encodeControlFrame({
      type: 'auth-ok',
      hasPassword: false,
      placementProtocol: COMPACT_PLACEMENT_PROTOCOL
    });
    sockets[3].onmessage({ data: auth.slice().buffer });
    await vi.advanceTimersByTimeAsync(30000);
    expect(sockets).toHaveLength(4);
    expect(status).toHaveBeenLastCalledWith('error', 'Cannot restore local room data', false);
    expect(engine.canEdit()).toBe(false);
  } finally {
    engine.destroy();
    restore.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(['v3', 'missing-v3-echo', 'wrong-v3-echo'] as const)(
  'checks the %s handshake before cache access and preserves authorized offline edits',
  async mode => {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      send = vi.fn();
      close = vi.fn();
      onmessage!: (event: { data: ArrayBuffer }) => void;
      onclose!: () => void;
      constructor() {
        sockets.push(this);
      }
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
    const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(null);
    const engine = new CollabSessionEngine({
      roomId: 'v3.ABCDEFGHIJKL',
      transportMode: 'websocket',
      authToken: 'test',
      profile: { name: 'Alice', color: '#ff0000' },
      callbacks: { onStatusChange: status, onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
    });
    try {
      const auth = encodeControlFrame({
        type: 'auth-ok',
        hasPassword: false,
        ...(mode === 'wrong-v3-echo'
          ? { placementProtocol: 'slots-v1' as unknown as typeof COMPACT_PLACEMENT_PROTOCOL }
          : mode === 'v3'
            ? { placementProtocol: COMPACT_PLACEMENT_PROTOCOL }
            : {})
      });
      const socket = sockets[0];
      await socket.receive(auth);
      if (mode === 'missing-v3-echo' || mode === 'wrong-v3-echo') {
        expect(status).toHaveBeenLastCalledWith('error', PLACEMENT_UPGRADE_MESSAGE, false);
        expect(socket.close).toHaveBeenCalledOnce();
        expect(restore).not.toHaveBeenCalled();
        expect(socket.send).not.toHaveBeenCalled();
        expect(isYDocInitialized(engine.doc)).toBe(false);
        expect(engine.canEdit()).toBe(false);
        expect(hasPlacementMode(engine.doc)).toBe(false);
        return;
      }
      await socket.receive(auth);
      expect(hasPlacementMode(engine.doc)).toBe(true);
      expect(hasCompactPlacementMode(engine.doc)).toBe(true);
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
      restore.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }
);

it('restores live transform previews after a local room returns from page cache', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  const channels: Channel[] = [];
  class Channel {
    postMessage = vi.fn();
    close = vi.fn();
    constructor() {
      channels.push(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', Channel);
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(null);
  const engine = new CollabSessionEngine({
    roomId: 'local-page-cache-motion',
    transportMode: 'local',
    fallbackRole: makeRoleDocument(),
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
    open() {
      throw new DOMException('Storage unavailable', 'QuotaExceededError');
    }
  });
  try {
    const { createCollabRoomOnServer } = await import('./collabSession');
    await expect(createCollabRoomOnServer(makeRoleDocument(), { transportMode: 'local' })).rejects.toThrow('Cannot save local room data');
    expect(setItem).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['compacted', 'timeout', 'replaced', 'live-map-only'] as const)('safely handles an oversized reconnect response when the worker is %s', async mode => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn<(frame: Uint8Array) => void>();
    close = vi.fn();
    onmessage!: (event: { data: ArrayBuffer }) => void;
    onclose!: () => void;
    constructor() {
      sockets.push(this);
    }
    async receive(frame: Uint8Array) {
      this.onmessage({ data: frame.slice().buffer });
      await vi.advanceTimersByTimeAsync(0);
    }
  }
  const workers: SyncWorker[] = [];
  class SyncWorker {
    onmessage!: (event: { data: Uint8Array }) => void;
    terminate = vi.fn();
    job!: Extract<cache.CacheWorkerJob, { kind: 'sync' }>;
    postMessage(job: SyncWorker['job']) {
      this.job = job;
    }
    constructor() {
      workers.push(this);
    }
    resolve() {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, this.job.snapshot);
      this.onmessage({ data: Y.encodeStateAsUpdate(copy, this.job.vector) });
      copy.destroy();
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('Worker', SyncWorker);
  const server = new Y.Doc();
  const role = makeRoleDocument({ name: 'seed' });
  replaceYDocFromRole(server, role);
  const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(Y.encodeStateAsUpdate(server));
  // Keep the scenarios independent. Failed storage is covered separately;
  // reconnect here should start from only this scenario's relay snapshot.
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockResolvedValue(true);
  const engine = new CollabSessionEngine({
    roomId: `v3.OVERSYNC${mode.slice(0, 4).toUpperCase().padEnd(4, '0')}`,
    transportMode: 'websocket',
    authToken: 'test',
    profile: { name: 'Alice', color: '#ff0000' },
    callbacks: { onStatusChange: vi.fn(), onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
  });
  try {
    const auth = encodeControlFrame({
      type: 'auth-ok',
      hasPassword: false,
      placementProtocol: COMPACT_PLACEMENT_PROTOCOL
    });
    await sockets[0].receive(auth);
    expect(Y.encodeStateVector(engine.doc)).toEqual(Y.encodeStateVector(server));
    sockets[0].onclose();
    const large = 'large'.repeat(70_000);
    if (mode === 'live-map-only') {
      expect(engine.applyLocalDiff(engine.committedRole(), { ...role, name: large }, 'live')).toBe(true);
    } else {
      engine.replaceFromRole({ ...role, name: large }, 'large');
      engine.replaceFromRole({ ...role, name: 'small' }, 'small');
    }
    const original = Y.encodeStateAsUpdate(engine.doc, Y.encodeStateVector(server));
    expect(original.length).toBeGreaterThan(256 * 1024);
    await vi.advanceTimersByTimeAsync(1000);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    sync.writeSyncStep1(enc, server);
    const request = encoding.toUint8Array(enc);
    const first = sockets[1];
    await first.receive(auth);
    await first.receive(request);
    const replies = (socket: Socket) => socket.send.mock.calls.map(([f]) => f).filter(f => f[0] === 0 && f[1] === 1);
    if (mode === 'live-map-only') {
      expect(workers).toHaveLength(0);
      expect(replies(first)).toHaveLength(1);
      const decoder = decoding.createDecoder(replies(first)[0].subarray(1));
      expect(decoding.readVarUint(decoder)).toBe(sync.messageYjsSyncStep2);
      expect(decoding.readVarUint8Array(decoder)).toEqual(original);
      Y.applyUpdate(server, original);
      expect(yDocToRoleDocument(server).name).toBe(large);
      expect(Y.encodeStateVector(server)).toEqual(Y.encodeStateVector(engine.doc));
      expect(engine.undoManager.undoByTxId('live')).toBe('applied');
      expect(engine.committedRole().name).toBe('seed');
      expect(engine.undoManager.redoByTxId('live')).toBe('applied');
      expect(engine.committedRole().name).toBe(large);
      return;
    }
    expect(workers).toHaveLength(1);
    expect(replies(first)).toHaveLength(0);
    let active = first;
    if (mode === 'replaced') {
      first.onclose();
      await vi.advanceTimersByTimeAsync(2000);
      active = sockets[2];
      await active.receive(auth);
      await active.receive(request);
      expect(workers).toHaveLength(2);
      workers[0].resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(replies(first)).toHaveLength(0);
      expect(replies(active)).toHaveLength(0);
    }
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(400);
    else {
      workers.at(-1)!.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
    const frames = replies(active);
    expect(frames).toHaveLength(1);
    expect(workers.at(-1)!.terminate).toHaveBeenCalledOnce();
    if (mode === 'timeout') expect(frames[0].length).toBeGreaterThan(original.length);
    else expect(frames[0].length).toBeLessThan(original.length / 10);
    const decoder = decoding.createDecoder(frames[0].subarray(1));
    sync.readSyncMessage(decoder, encoding.createEncoder(), server, 'peer');
    expect(yDocToRoleDocument(server).name).toBe('small');
    expect(Y.encodeStateVector(server)).toEqual(Y.encodeStateVector(engine.doc));
    if (mode !== 'replaced') {
      expect(engine.undoManager.undoByTxId('small')).toBe('applied');
      expect(engine.committedRole().name.length).toBe(350_000);
      expect(engine.undoManager.redoByTxId('small')).toBe('applied');
      expect(engine.committedRole().name).toBe('small');
    }
  } finally {
    engine.destroy();
    await vi.advanceTimersByTimeAsync(0);
    server.destroy();
    restore.mockRestore();
    write.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(['no reply', 'no initial snapshot', 'password gate', 'destroyed'] as const)(
  'handles a WebSocket initial sync with %s without stranding the room',
  async scenario => {
    vi.useFakeTimers();
    const sockets: RoomSocket[] = [];
    class RoomSocket {
      static OPEN = 1;
      readyState = RoomSocket.OPEN;
      send = vi.fn();
      close = vi.fn(() => this.onclose());
      onclose!: () => void;
      onmessage!: (event: { data: ArrayBuffer }) => void;
      constructor() {
        sockets.push(this);
      }
      receive(frame: Uint8Array) {
        this.onmessage({ data: frame.slice().buffer });
        return vi.advanceTimersByTimeAsync(0);
      }
    }
    vi.stubGlobal('WebSocket', RoomSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => ({
        ok: true,
        json: async () => (init.method === 'POST' ? { authToken: 'fixture-token' } : { exists: true, hasPassword: scenario === 'password gate' })
      }))
    );
    const status = vi.fn();
    const restore = vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(null);
    const server = new Y.Doc();
    replaceYDocFromRole(server, makeRoleDocument({ name: 'Recovered' }));
    const engine = new CollabSessionEngine({
      roomId: 'v3.STALLEDSOCK1',
      transportMode: 'websocket',
      profile: { name: 'Alice', color: '#ff0000' },
      callbacks: { onStatusChange: status, onRemoteRoleChange: vi.fn(), onPeersChange: vi.fn() }
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(1);
      const first = sockets[0];
      const hasPassword = scenario === 'password gate';
      const auth = encodeControlFrame({ type: 'auth-ok', hasPassword, placementProtocol: COMPACT_PLACEMENT_PROTOCOL });
      if (scenario === 'password gate') {
        await first.receive(encodeControlFrame({ type: 'auth-required' }));
        await vi.advanceTimersByTimeAsync(61_000);
        expect(first.close).not.toHaveBeenCalled();
        expect(sockets).toHaveLength(1);
        expect(status).toHaveBeenLastCalledWith('auth-required', null, true);
        await expect(engine.submitPassword('test-password')).resolves.toBe(true);
        expect(first.send).toHaveBeenCalledTimes(1);
      }
      if (scenario === 'destroyed') {
        engine.destroy();
        await vi.advanceTimersByTimeAsync(61_000);
        expect(first.close).toHaveBeenCalledTimes(1);
        expect(sockets).toHaveLength(1);
        return;
      }
      if (scenario === 'no initial snapshot') await first.receive(auth);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(first.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(first.close).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(2);
      const retry = sockets[1];
      await retry.receive(auth);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      sync.writeSyncStep2(encoder, server);
      await retry.receive(encoding.toUint8Array(encoder));
      expect(engine.isSynced()).toBe(true);
      expect(status).toHaveBeenLastCalledWith('connected', null, hasPassword);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(retry.close).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(2);
    } finally {
      engine.destroy();
      server.destroy();
      restore.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }
);
