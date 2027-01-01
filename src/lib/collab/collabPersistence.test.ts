import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { bytesToBase64 } from './collabFrameProtocol';
import { CollabPersistenceManager, restoreSessionState } from './collabPersistence';
import * as cache from './roomCacheWriter';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['durable-duplicate', 'not-durable', 'new-delete', 'unresolved-delete', 'unresolved-struct'] as const)(
  'preserves checkpoint provenance when the checkpoint is %s',
  async mode => {
    const seed = new Y.Doc();
    const doc = new Y.Doc();
    const room = 'provenance-' + mode;
    const manager = new CollabPersistenceManager(room);
    vi.useFakeTimers();
    vi.stubGlobal('indexedDB', {});
    const updates: Uint8Array[] = [];
    seed.on('update', update => updates.push(update));
    try {
      const root = seed.getMap('root');
      root.set('container', new Y.Map());
      const child = root.get('container') as Y.Map<number>;
      child.set('x', 1);
      child.delete('x');
      let cached = Y.mergeUpdates(updates.slice(0, 2));
      let checkpoint = updates[2];
      if (mode === 'durable-duplicate' || mode === 'not-durable') cached = Y.mergeUpdates(updates);
      if (mode === 'unresolved-delete') cached = updates[0];
      if (mode === 'unresolved-struct') {
        cached = Uint8Array.of(0, 0);
        checkpoint = updates[1];
      }
      const storage = { getItem: vi.fn(() => bytesToBase64(checkpoint)), removeItem: vi.fn() };
      vi.stubGlobal('sessionStorage', storage);
      vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(cached);
      const databaseWrite = vi.spyOn(cache, 'writeCollabRoomUpdate').mockResolvedValue(false);
      const state = await restoreSessionState(room);
      expect(state.durable).toBe(true);
      manager.applyCachedAndReloadCheckpoint(doc, {
        ...state,
        durable: mode !== 'not-durable'
      });
      if (mode === 'durable-duplicate') {
        expect(databaseWrite).not.toHaveBeenCalled();
        expect(storage.removeItem).toHaveBeenCalledOnce();
      } else {
        expect(databaseWrite).toHaveBeenCalledWith(room, checkpoint, expect.any(Function));
        await Promise.resolve();
        expect(storage.removeItem).not.toHaveBeenCalled();
      }
      if (mode === 'unresolved-delete') expect(doc.store.pendingDs).not.toBeNull();
      if (mode === 'unresolved-struct') expect(doc.store.pendingStructs).not.toBeNull();
      if (mode === 'new-delete') expect((doc.getMap('root').get('container') as Y.Map<number>).has('x')).toBe(false);
    } finally {
      vi.mocked(cache.writeCollabRoomUpdate).mockResolvedValue(true);
      manager.destroy();
      await vi.advanceTimersByTimeAsync(1000);
      vi.useRealTimers();
      seed.destroy();
      doc.destroy();
    }
  }
);

it('marks a merged in-flight save as not durable when opening the room again', async () => {
  const author = new Y.Doc();
  const reader = new Y.Doc();
  const manager = new CollabPersistenceManager('in-flight');
  vi.stubGlobal('indexedDB', {});
  let finish!: (saved: boolean) => void;
  vi.spyOn(cache, 'writeCollabRoomUpdate').mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(null);
  try {
    author.getMap('root').set('x', 3);
    manager.enqueueUpdate(Y.encodeStateAsUpdate(author));
    manager.flush();
    const read = await restoreSessionState('in-flight');
    expect(read.durable).toBe(false);
    Y.applyUpdate(reader, read.update!);
    expect(reader.getMap('root').get('x')).toBe(3);
  } finally {
    manager.destroy();
    finish(true);
    await Promise.resolve();
    author.destroy();
    reader.destroy();
  }
});

it.each(['queued', 'in-flight'] as const)('recovers a %s edit after both writes fail on exit, without a pagehide', async mode => {
  const room = 'failed-exit-' + mode;
  const author = new Y.Doc();
  const reader = new Y.Doc();
  const manager = new CollabPersistenceManager(room);
  const recovery = new CollabPersistenceManager(room);
  const journal = new Map<string, string>();
  const shared = new Map<string, string>();
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('localStorage', {
    get length() {
      return shared.size;
    },
    key: (i: number) => [...shared.keys()][i] ?? null,
    getItem: (key: string) => shared.get(key) ?? null,
    setItem: (key: string, value: string) => shared.set(key, value),
    removeItem: (key: string) => shared.delete(key)
  });
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => journal.get(key) ?? null,
    setItem: (key: string, value: string) => journal.set(key, value),
    removeItem: (key: string) => journal.delete(key)
  });
  vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(null);
  let fail!: (saved: boolean) => void;
  const write = vi
    .spyOn(cache, 'writeCollabRoomUpdate')
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          fail = resolve;
        })
    )
    .mockRejectedValueOnce(new Error('write aborted'))
    .mockResolvedValue(true);
  try {
    author.getMap('root').set('x', 3);
    manager.enqueueUpdate(Y.encodeStateAsUpdate(author));
    if (mode === 'in-flight') manager.flush();
    manager.destroy();
    expect(journal.size).toBe(0);
    fail(false);
    // Let both saves finish before reopening the room.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(write).toHaveBeenCalledTimes(2);
    expect(shared.size).toBe(1);

    const another = await restoreSessionState('other-room');
    expect(another).toEqual({ update: null, durable: true });
    const state = await restoreSessionState(room);
    expect(state).toEqual({ update: null, durable: true });
    recovery.applyCachedAndReloadCheckpoint(reader, state);
    expect(reader.getMap('root').get('x')).toBe(3);
    expect(write).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => {
      expect(journal.size).toBe(0);
      expect(shared.size).toBe(0);
    });
  } finally {
    manager.destroy();
    recovery.destroy();
    author.destroy();
    reader.destroy();
  }
});

it('replays final edits from two closed tabs only in the matching room, then clears them after the save', async () => {
  const entries = new Map<string, string>();
  const localStorage = {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key)
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('indexedDB', {});
  let finish!: (saved: boolean) => void;
  const write = vi
    .spyOn(cache, 'writeCollabRoomUpdate')
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        })
    )
    .mockResolvedValue(true);
  const authors = [new Y.Doc(), new Y.Doc()];
  const managers = authors.map(() => new CollabPersistenceManager('room-a'));
  const recovered = new Y.Doc();
  const unrelated = new Y.Doc();
  try {
    authors.forEach((author, index) => {
      author.getMap('root').set(String(index), index + 1);
      managers[index].enqueueUpdate(Y.encodeStateAsUpdate(author));
      managers[index].checkpointForReload(true);
    });
    expect(entries.size).toBe(2);
    new CollabPersistenceManager('room-ab').applyCachedAndReloadCheckpoint(unrelated, { update: null, durable: true });
    expect(unrelated.getMap('root').size).toBe(0);
    expect(write).not.toHaveBeenCalled();

    new CollabPersistenceManager('room-a').applyCachedAndReloadCheckpoint(recovered, { update: null, durable: true });
    expect(recovered.getMap('root').toJSON()).toEqual({ '0': 1, '1': 2 });
    expect(write).toHaveBeenCalledOnce();
    expect(entries.size).toBe(2);
    finish(true);
    await vi.waitFor(() => expect(entries.size).toBe(0));
  } finally {
    for (const manager of managers) manager.destroy();
    for (const doc of [...authors, recovered, unrelated]) doc.destroy();
  }
});

it('does not share a large checkpoint across tabs or change the same-tab fallback', () => {
  vi.stubGlobal('localStorage', { length: 0, setItem: vi.fn() });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('indexedDB', {});
  vi.spyOn(cache, 'writeCollabRoomUpdate').mockResolvedValue(true);
  const doc = new Y.Doc();
  const manager = new CollabPersistenceManager('large');
  try {
    doc.getMap('root').set('name', 'x'.repeat(70_000));
    manager.enqueueUpdate(Y.encodeStateAsUpdate(doc));
    manager.checkpointForReload(true);
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(sessionStorage.setItem).toHaveBeenCalledOnce();
  } finally {
    manager.destroy();
    doc.destroy();
  }
});

it.each(['exact', 'newer', 'preexisting', 'cross-tab', 'failed', 'grown', 'resume-before-commit'] as const)(
  'clears only the exact durable same-tab pagehide checkpoint (%s)',
  async mode => {
    const author = new Y.Doc();
    const view = new Y.Doc();
    const room = 'page-cache-' + mode;
    const manager = new CollabPersistenceManager(room);
    const key = 'tw-collab-pending:' + room;
    const journal = new Map<string, string>();
    const updates: Uint8Array[] = [];
    const local = { length: 0, setItem: vi.fn() };
    vi.stubGlobal('indexedDB', {});
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => journal.get(k) ?? null,
      setItem: (k: string, value: string) => journal.set(k, value),
      removeItem: (k: string) => journal.delete(k)
    });
    author.on('update', bytes => updates.push(bytes));
    let finish!: (saved: boolean) => void;
    const write = vi
      .spyOn(cache, 'writeCollabRoomUpdate')
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve;
          })
      )
      .mockResolvedValue(false);
    vi.useFakeTimers();
    try {
      author.getMap('root').set('old', 1);
      author.getMap('root').delete('old');
      author.getMap('root').set('new', 2);
      if (mode === 'preexisting') journal.set(key, bytesToBase64(updates[2]));
      manager.enqueueUpdate(updates[0]);
      manager.enqueueUpdate(updates[1]);
      manager.checkpointForReload(mode === 'cross-tab');
      const checkpoint = journal.get(key);
      expect(checkpoint).toBeDefined();
      if (mode === 'grown') manager.enqueueUpdate(updates[2]);
      manager.flush();
      expect(journal.get(key)).toBe(checkpoint);
      if (mode === 'newer') journal.set(key, bytesToBase64(updates[2]));
      if (mode === 'resume-before-commit') {
        manager.applyCachedAndReloadCheckpoint(view, null);
        expect(write).toHaveBeenCalledTimes(2);
        expect(view.getMap('root').has('old')).toBe(false);
      }
      finish(mode !== 'failed');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      if (mode === 'exact' || mode === 'resume-before-commit') {
        expect(journal.has(key)).toBe(false);
      } else {
        expect(journal.get(key)).toBe(mode === 'newer' ? bytesToBase64(updates[2]) : checkpoint);
      }
      if (mode === 'failed') {
        await vi.advanceTimersByTimeAsync(450);
        expect(write).toHaveBeenCalledTimes(2);
        expect(journal.get(key)).toBe(checkpoint);
        write.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      if (mode === 'cross-tab') expect(local.setItem).toHaveBeenCalledOnce();
    } finally {
      write.mockResolvedValue(true);
      manager.destroy();
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
      author.destroy();
      view.destroy();
    }
  }
);

it.each(['!', 'AQ=='])('ignores invalid same-tab checkpoint %s without blocking other recovery', async invalid => {
  const cached = new Y.Doc();
  const author = new Y.Doc();
  const doc = new Y.Doc();
  vi.useFakeTimers();
  const manager = new CollabPersistenceManager('checkpoint-corruption');
  const recovery = new CollabPersistenceManager('checkpoint-corruption');
  const session = new Map([['tw-collab-pending:checkpoint-corruption', invalid]]);
  const closing = new Map<string, string>();
  const wrapStorage = (entries: Map<string, string>) => ({
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key)
  });
  vi.stubGlobal('sessionStorage', wrapStorage(session));
  vi.stubGlobal('localStorage', wrapStorage(closing));
  vi.stubGlobal('indexedDB', {});
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockResolvedValue(false);
  try {
    cached.getMap('root').set('cached', 1);
    author.getMap('root').set('fromClosingTab', 2);
    closing.set('tw-collab-closing:checkpoint-corruption:fixture', bytesToBase64(Y.encodeStateAsUpdate(author)));
    manager.applyCachedAndReloadCheckpoint(doc, { durable: true, update: Y.encodeStateAsUpdate(cached) });
    expect(doc.getMap('root').toJSON()).toEqual({ cached: 1, fromClosingTab: 2 });
    expect(write).toHaveBeenCalledOnce();

    // An invalid older backup must not prevent writing a fresh pagehide backup.
    session.set('tw-collab-pending:checkpoint-corruption', invalid);
    author.getMap('root').set('newer', 3);
    manager.enqueueUpdate(Y.encodeStateAsUpdate(author));
    manager.checkpointForReload(true);
    const reopened = new Y.Doc();
    try {
      recovery.applyCachedAndReloadCheckpoint(reopened, null);
      expect(reopened.getMap('root').toJSON()).toEqual({ fromClosingTab: 2, newer: 3 });
    } finally {
      reopened.destroy();
    }
  } finally {
    write.mockResolvedValue(true);
    manager.destroy();
    recovery.destroy();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    cached.destroy();
    author.destroy();
    doc.destroy();
  }
});

it.each(['pagehide', 'leave'] as const)('keeps offline deletions when IndexedDB is unavailable at %s', async exit => {
  vi.useFakeTimers();
  const room = 'no-indexed-db-' + exit;
  const recovery = new CollabPersistenceManager(room);
  const doc = new Y.Doc();
  const restored = new Y.Doc();
  const manager = new CollabPersistenceManager(room);
  const journal = new Map<string, string>();
  vi.stubGlobal('indexedDB', undefined);
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => journal.get(key) ?? null,
    setItem: (key: string, value: string) => journal.set(key, value),
    removeItem: (key: string) => journal.delete(key)
  });
  try {
    doc.getMap('root').set('offline', 'original');
    const base = Y.encodeStateAsUpdate(doc);
    const vector = Y.encodeStateVector(doc);
    doc.getMap('root').delete('offline');
    manager.enqueueUpdate(Y.encodeStateAsUpdate(doc, vector));
    if (exit === 'pagehide') manager.checkpointForReload(true);
    manager.destroy();
    const cached = await restoreSessionState(room);
    recovery.applyCachedAndReloadCheckpoint(restored, cached);
    Y.applyUpdate(restored, base);
    expect(restored.getMap('root').has('offline')).toBe(false);
  } finally {
    manager.destroy();
    recovery.destroy();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    doc.destroy();
    restored.destroy();
  }
});

it.each([
  { quotaExceeded: true, leftRoom: false, bytes: 32 },
  { quotaExceeded: false, leftRoom: false, bytes: 32 },
  { quotaExceeded: true, leftRoom: true, bytes: 32 },
  { quotaExceeded: true, leftRoom: false, bytes: 3 * 1024 * 1024 },
  { quotaExceeded: true, leftRoom: false, bytes: 100 * 1024 },
  { quotaExceeded: false, leftRoom: false, bytes: 100 * 1024 },
  { quotaExceeded: false, leftRoom: false, bytes: 3 * 1024 * 1024 },
  { quotaExceeded: true, leftRoom: true, bytes: 100 * 1024 },
  { quotaExceeded: false, leftRoom: true, bytes: 3 * 1024 * 1024 }
])('protects an in-flight edit if reload backup fails ($quotaExceeded, left room: $leftRoom, bytes: $bytes)', async ({ quotaExceeded, leftRoom, bytes }) => {
  const windowTarget = new EventTarget();
  const add = vi.spyOn(windowTarget, 'addEventListener');
  const remove = vi.spyOn(windowTarget, 'removeEventListener');
  vi.stubGlobal('window', windowTarget);
  vi.stubGlobal('indexedDB', {});
  let savedValue: string | null = null;
  vi.stubGlobal('sessionStorage', {
    getItem: () => savedValue,
    setItem: (_: string, value: string) => {
      if (quotaExceeded) throw new Error('Quota exceeded');
      savedValue = value;
    },
    removeItem: () => {
      savedValue = null;
    }
  });
  const manager = new CollabPersistenceManager('large-unsaved');
  const doc = new Y.Doc();
  let finish!: (value: boolean) => void;
  let committed: (() => void) | undefined;
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockImplementation((_roomId, _update, onCommitted) => {
    committed = onCommitted;
    return new Promise(resolve => {
      finish = resolve;
    });
  });
  try {
    doc.getMap('role').set('text', 'x'.repeat(bytes));
    manager.enqueueUpdate(Y.encodeStateAsUpdate(doc));
    if (bytes < 3 * 1024 * 1024) expect(write).not.toHaveBeenCalled();
    else expect(write).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledOnce();
    if (leftRoom) manager.destroy();
    else manager.flush();
    expect(write).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    const exit = new Event('beforeunload', { cancelable: true });
    Object.defineProperty(exit, 'returnValue', { value: false, writable: true });
    windowTarget.dispatchEvent(exit);
    expect(exit.defaultPrevented).toBe(quotaExceeded);
    expect(Boolean(savedValue)).toBe(!quotaExceeded);
    committed?.();
    finish(true);
    await Promise.resolve();
    expect(remove).toHaveBeenCalledOnce();
    expect(windowTarget.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  } finally {
    manager.destroy();
    doc.destroy();
  }
});

it.each(['missing-disk', 'full-checkpoint', 'available-checkpoint'] as const)(
  'keeps the last edit on same-tab rejoin after failed exit saves (%s)',
  async mode => {
    vi.useFakeTimers();
    const room = `failed-exit-${mode}`;
    const recovery = new CollabPersistenceManager(room);
    const author = new Y.Doc();
    const rejoined = new Y.Doc();
    const manager = new CollabPersistenceManager(room);
    const storage = new Map<string, string>();
    const windowTarget = new EventTarget();
    const remove = vi.spyOn(windowTarget, 'removeEventListener');
    vi.stubGlobal('window', windowTarget);
    vi.stubGlobal('indexedDB', mode === 'missing-disk' ? undefined : {});
    const shared = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return shared.size;
      },
      key: (i: number) => [...shared.keys()][i] ?? null,
      getItem: (key: string) => shared.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (mode !== 'available-checkpoint') throw new Error('Storage unavailable');
        shared.set(key, value);
      },
      removeItem: (key: string) => shared.delete(key)
    });
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (mode !== 'available-checkpoint') throw new Error('Quota exceeded');
        storage.set(key, value);
      },
      removeItem: (key: string) => storage.delete(key)
    });
    const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockResolvedValue(false);
    vi.spyOn(cache, 'restoreCollabRoomCache').mockResolvedValue(null);
    try {
      author.getMap('role').set('name', 'edit before leaving');
      manager.enqueueUpdate(Y.encodeStateAsUpdate(author));
      manager.destroy();
      await vi.advanceTimersByTimeAsync(10);
      expect(write).toHaveBeenCalledTimes(2);
      expect((await restoreSessionState('neighbor')).update).toBeNull();
      const state = await restoreSessionState(room);
      expect(state.durable).toBe(mode === 'available-checkpoint');
      expect(shared.size).toBe(mode === 'available-checkpoint' ? 1 : 0);
      recovery.applyCachedAndReloadCheckpoint(rejoined, state);
      expect(rejoined.getMap('role').get('name')).toBe('edit before leaving');
      if (mode !== 'available-checkpoint') {
        expect(remove).not.toHaveBeenCalled();
        vi.stubGlobal('indexedDB', {});
        write.mockImplementation(async (_id, _update, onCommitted) => {
          onCommitted?.();
          return true;
        });
        await vi.advanceTimersByTimeAsync(900);
        expect(remove).toHaveBeenCalledOnce();
        expect((await restoreSessionState(room)).durable).toBe(true);
      }
    } finally {
      write.mockResolvedValue(true);
      recovery.destroy();
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
      rejoined.destroy();
      author.destroy();
    }
  }
);

it.each(['write pending', 'write failed', 'shared backup initially unavailable'] as const)(
  'recovers a previously restored same-tab checkpoint from a subsequently closed tab (%s)',
  async status => {
    vi.useFakeTimers();
    const room = `recovered-tab-close-${status}`;
    const author = new Y.Doc();
    const restored = new Y.Doc();
    const fresh = new Y.Doc();
    const manager = new CollabPersistenceManager(room);
    const freshManager = new CollabPersistenceManager(room);
    const session = new Map<string, string>();
    const closing = new Map<string, string>();
    const wrap = (entries: Map<string, string>) => ({
      get length() {
        return entries.size;
      },
      key: (i: number) => [...entries.keys()][i] ?? null,
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
      removeItem: (key: string) => entries.delete(key)
    });
    vi.stubGlobal('sessionStorage', wrap(session));
    let closingBlocked = status === 'shared backup initially unavailable';
    const local = {
      ...wrap(closing),
      get length() {
        return closing.size;
      },
      setItem(key: string, value: string) {
        if (closingBlocked) throw new Error('Quota exceeded');
        closing.set(key, value);
      }
    };
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('indexedDB', {});
    let finish: ((saved: boolean) => void) | undefined;
    const write = vi
      .spyOn(cache, 'writeCollabRoomUpdate')
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve;
          })
      )
      .mockResolvedValue(true);
    try {
      author.getMap('root').set('offline', 'original');
      const base = Y.encodeStateAsUpdate(author);
      const clock = Y.encodeStateVector(author);
      author.getMap('root').delete('offline');
      author.getMap('root').set('recovered', 123);
      const checkpoint = Y.encodeStateAsUpdate(author, clock);
      session.set('tw-collab-pending:' + room, bytesToBase64(checkpoint));

      manager.applyCachedAndReloadCheckpoint(restored, { durable: true, update: base });
      expect(restored.getMap('root').toJSON()).toEqual({ recovered: 123 });
      if (status === 'write failed') {
        finish?.(false);
        await Promise.resolve();
      }

      closingBlocked = false;
      // The tab made no further edits after it recovered the old checkpoint.
      manager.checkpointForReload(true);
      manager.destroy();
      session.clear(); // a fresh tab cannot read another tab's sessionStorage
      freshManager.applyCachedAndReloadCheckpoint(fresh, { durable: true, update: base });
      expect(fresh.getMap('root').toJSON()).toEqual({ recovered: 123 });
      expect(write).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(closing.size).toBe(0));
      finish?.(true);
    } finally {
      manager.destroy();
      freshManager.destroy();
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
      author.destroy();
      restored.destroy();
      fresh.destroy();
    }
  }
);

it.each([false, true])('clears only the recovered backup after durability (already durable=%s)', async alreadyDurable => {
  const room = 'recovered-durable-' + alreadyDurable;
  const author = new Y.Doc();
  const view = new Y.Doc();
  const manager = new CollabPersistenceManager(room);
  const session = new Map<string, string>();
  const closing = new Map<string, string>();
  const wrap = (entries: Map<string, string>) => ({
    get length() {
      return entries.size;
    },
    key: (i: number) => [...entries.keys()][i] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key)
  });
  vi.stubGlobal('sessionStorage', wrap(session));
  vi.stubGlobal('localStorage', wrap(closing));
  vi.stubGlobal('indexedDB', {});
  let finish: ((saved: boolean) => void) | undefined;
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  try {
    author.getMap('root').set('restored', true);
    const checkpoint = Y.encodeStateAsUpdate(author);
    const key = 'tw-collab-pending:' + room;
    session.set(key, bytesToBase64(checkpoint));
    manager.applyCachedAndReloadCheckpoint(view, { update: alreadyDurable ? checkpoint : null, durable: true });
    if (alreadyDurable) {
      expect(write).not.toHaveBeenCalled();
      expect(closing.size).toBe(0);
      expect(session.has(key)).toBe(false);
    } else {
      expect(closing.size).toBe(1);
      expect(write).toHaveBeenCalledOnce();
      const before = Y.encodeStateVector(author);
      author.getMap('root').set('later', true);
      const later = bytesToBase64(Y.encodeStateAsUpdate(author, before));
      const concurrent = 'tw-collab-closing:' + room + ':later';
      closing.set(concurrent, later);
      session.set(key, later);
      finish?.(true);
      await vi.waitFor(() => expect([...closing]).toEqual([[concurrent, later]]));
      expect(session.get(key)).toBe(later);
    }
  } finally {
    manager.destroy();
    view.destroy();
    author.destroy();
  }
});

it.each(['first-failure', 'two-failures', 'coalesced-edit'] as const)(
  'retries an idle recovered large checkpoint and clears only durable receipts (%s)',
  async mode => {
    vi.useFakeTimers();
    const room = 'recovery-retry-' + mode;
    const key = 'tw-collab-pending:' + room;
    const doc = new Y.Doc();
    const view = new Y.Doc();
    const disk = new Y.Doc();
    const manager = new CollabPersistenceManager(room);
    const session = new Map<string, string>();
    const closing = new Map<string, string>();
    const storage = (entries: Map<string, string>) => ({
      get length() {
        return entries.size;
      },
      key: (i: number) => [...entries.keys()][i] ?? null,
      getItem: (k: string) => entries.get(k) ?? null,
      setItem: (k: string, value: string) => entries.set(k, value),
      removeItem: (k: string) => entries.delete(k)
    });
    vi.stubGlobal('sessionStorage', storage(session));
    vi.stubGlobal('localStorage', storage(closing));
    vi.stubGlobal('indexedDB', {});
    let failures = mode === 'first-failure' ? 1 : 2;
    const persist = vi.spyOn(cache, 'writeCollabRoomUpdate').mockImplementation(async (_room, update, onCommitted) => {
      if (failures-- > 0) return false;
      Y.applyUpdate(disk, update);
      onCommitted?.();
      return true;
    });
    vi.spyOn(cache, 'restoreCollabRoomCache').mockImplementation(async () => Y.encodeStateAsUpdate(disk));
    try {
      doc.getMap('role').set('large', 'a'.repeat(140_000));
      const update = Y.encodeStateAsUpdate(doc);
      const checkpoint = bytesToBase64(update);
      session.set(key, checkpoint);
      manager.applyCachedAndReloadCheckpoint(view, { update: null, durable: true });
      expect(view.getMap('role').get('large')).toBe('a'.repeat(140_000));
      expect(closing.size).toBe(0);
      expect(persist).toHaveBeenCalledTimes(1);
      // Same manager reauth must not append the same pending checkpoint again.
      manager.applyCachedAndReloadCheckpoint(view, null);
      expect(persist).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(450);
      if (mode !== 'first-failure') {
        expect(session.get(key)).toBe(checkpoint);
        if (mode === 'coalesced-edit') {
          const vector = Y.encodeStateVector(doc);
          doc.getMap('role').set('later', 17);
          manager.enqueueUpdate(Y.encodeStateAsUpdate(doc, vector));
        }
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect(disk.getMap('role').get('large')).toBe('a'.repeat(140_000));
      expect(disk.getMap('role').get('later')).toBe(mode === 'coalesced-edit' ? 17 : undefined);
      expect(session.has(key)).toBe(false);
      expect((await restoreSessionState(room)).durable).toBe(true);
      expect(persist).toHaveBeenCalledTimes(mode === 'first-failure' ? 2 : 3);
    } finally {
      manager.destroy();
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
      doc.destroy();
      view.destroy();
      disk.destroy();
    }
  }
);

it.each([
  { recovered: true, large: false },
  { recovered: true, large: true },
  { recovered: false, large: false },
  { recovered: false, large: true }
])('keeps failed writes protected after leaving (recovered=$recovered, large=$large)', async ({ recovered, large }) => {
  vi.useFakeTimers();
  const room = `exit-write-${recovered}-${large}`;
  const key = 'tw-collab-pending:' + room;
  const manager = new CollabPersistenceManager(room);
  const author = new Y.Doc();
  const view = new Y.Doc();
  const disk = new Y.Doc();
  const session = new Map<string, string>();
  const closing = new Map<string, string>();
  const storage = (entries: Map<string, string>) => ({
    get length() {
      return entries.size;
    },
    key: (i: number) => [...entries.keys()][i] ?? null,
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, value: string) => entries.set(k, value),
    removeItem: (k: string) => entries.delete(k)
  });
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('sessionStorage', storage(session));
  vi.stubGlobal('localStorage', storage(closing));
  const windowTarget = new EventTarget();
  vi.stubGlobal('window', windowTarget);
  const canLeave = () => {
    const event = new Event('beforeunload', { cancelable: true });
    Object.defineProperty(event, 'returnValue', { value: false, writable: true });
    return windowTarget.dispatchEvent(event);
  };
  let blocked = true;
  const text = 'a'.repeat(large ? 140_000 : 300);
  const write = vi.spyOn(cache, 'writeCollabRoomUpdate').mockImplementation(async (_id, update, onCommitted) => {
    if (blocked) return false;
    Y.applyUpdate(disk, update);
    onCommitted?.();
    return true;
  });
  vi.spyOn(cache, 'restoreCollabRoomCache').mockImplementation(async () => Y.encodeStateAsUpdate(disk));
  try {
    author.getMap('role').set('text', text);
    const update = Y.encodeStateAsUpdate(author);
    if (recovered) {
      session.set(key, bytesToBase64(update));
      manager.applyCachedAndReloadCheckpoint(view, { update: null, durable: true });
      expect(view.getMap('role').get('text')).toBe(text);
    } else manager.enqueueUpdate(update);
    // Normal edits still support same-tab reload before leaving.
    expect(canLeave()).toBe(!recovered || !large);
    manager.destroy();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).toHaveBeenCalledTimes(large ? 3 : 2);
    expect(canLeave()).toBe(!large);
    expect((await restoreSessionState(room)).durable).toBe(!large);
    expect(closing.size).toBe(large ? 0 : 1);
    blocked = false;
    await vi.advanceTimersByTimeAsync(2_000);
    if (large) {
      expect(disk.getMap('role').get('text')).toBe(text);
      expect(session.has(key)).toBe(false);
      expect((await restoreSessionState(room)).durable).toBe(true);
      expect(write).toHaveBeenCalledTimes(4);
    } else {
      expect(write).toHaveBeenCalledTimes(2);
    }
    expect(canLeave()).toBe(true);
  } finally {
    blocked = false;
    manager.destroy();
    await vi.advanceTimersByTimeAsync(3_000);
    vi.useRealTimers();
    author.destroy();
    view.destroy();
    disk.destroy();
  }
});

it('does not consume shared checkpoint capacity by re-encoding the same causal update', () => {
  const shared = new Map<string, string>();
  const sessions = Array.from({ length: 3 }, () => new Map<string, string>());
  let tab = 0;
  vi.stubGlobal('localStorage', {
    get length() {
      return shared.size;
    },
    key: (i: number) => [...shared.keys()][i] ?? null,
    getItem: (key: string) => shared.get(key) ?? null,
    setItem: (key: string, value: string) => shared.set(key, value),
    removeItem: (key: string) => shared.delete(key)
  });
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => sessions[tab].get(key) ?? null,
    setItem: (key: string, value: string) => sessions[tab].set(key, value),
    removeItem: (key: string) => sessions[tab].delete(key)
  });
  vi.stubGlobal('indexedDB', {});
  vi.spyOn(cache, 'writeCollabRoomUpdate').mockResolvedValue(true);
  const seed = new Y.Doc();
  seed.clientID = 100;
  const docs = Array.from({ length: 3 }, () => new Y.Doc());
  const managers = docs.map(() => new CollabPersistenceManager('same-checkpoint'));
  try {
    for (let i = 0; i < 3; i++) seed.getMap('root').set('old' + i, i);
    const merged = new Y.Doc();
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(seed));
    try {
      for (let i = 0; i < docs.length; i++) {
        tab = i;
        const doc = docs[i];
        doc.clientID = 110 + i;
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(merged));
        const vector = Y.encodeStateVector(doc);
        doc.transact(() => {
          doc.getMap('root').delete('old' + i);
          doc.getMap('root').set('new' + i, 'x'.repeat(61_000));
          if (i > 0) doc.getMap('root').set('new' + (i - 1), 'next');
        });
        const update = Y.encodeStateAsUpdate(doc, vector);
        Y.applyUpdate(merged, update);
        managers[i].enqueueUpdate(update);
        expect(managers[i].checkpointForReload(true, true)).toBe(true);
        expect(managers[i].checkpointForReload(true, true)).toBe(true);
        expect(shared.size).toBe(i + 1);
      }
      expect([...shared.values()].reduce((total, encoded) => total + encoded.length, 0)).toBeLessThan(256 * 1024);
    } finally {
      merged.destroy();
    }
  } finally {
    managers.forEach((manager, i) => {
      tab = i;
      manager.destroy();
    });
    for (const doc of [seed, ...docs]) doc.destroy();
  }
});
