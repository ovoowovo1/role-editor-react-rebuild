import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { CollabPersistenceManager, restoreSessionState } from './collabPersistence';
import { appendCollabRoomUpdate, loadCollabRoomState } from './indexedDbStore';
import { writeCollabRoomUpdate, type CacheWorkerJob } from './roomCacheWriter';

vi.mock('./indexedDbStore', { spy: true });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([
  { count: 7, total: 180_000, minimum: null },
  { count: 8, total: 180_000, minimum: 8 },
  { count: 8, total: 4096, minimum: null },
  { count: 64, total: 4096, minimum: null },
  { count: 65, total: 4096, minimum: 65 }
])('compacts $count journal entries after appending $total bytes only when needed', async ({ count, total, minimum }) => {
  const jobs: CacheWorkerJob[] = [];
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: null }) => void;
      postMessage(job: CacheWorkerJob) {
        jobs.push(job);
        this.onmessage?.({ data: null });
      }
      terminate() {}
    }
  );
  vi.mocked(appendCollabRoomUpdate).mockResolvedValue(count);
  expect(await writeCollabRoomUpdate('synthetic-room', new Uint8Array(total))).toBe(true);
  expect(jobs).toEqual(minimum === null ? [] : [{ kind: 'compact', roomId: 'synthetic-room', minimum }]);
});

it('keeps an appended journal restorable when a background worker cannot start', async () => {
  vi.stubGlobal(
    'Worker',
    class {
      constructor() {
        throw new Error('disabled');
      }
    }
  );
  vi.mocked(appendCollabRoomUpdate).mockResolvedValue(8);
  expect(await writeCollabRoomUpdate('synthetic-room', new Uint8Array(180_000))).toBe(true);
});

it('signals durability before compaction but keeps the writer promise tied to completion', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: null }) => void;
      postMessage() {
        finish = () => this.onmessage?.({ data: null });
      }
      terminate() {}
    }
  );
  vi.mocked(appendCollabRoomUpdate).mockResolvedValueOnce(8).mockResolvedValueOnce(0);
  const batch = new Uint8Array(180_000);
  try {
    const committed = vi.fn();
    const done = vi.fn();
    const writing = writeCollabRoomUpdate('room', batch, committed);
    void writing.then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(committed).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    const abandoned = vi.fn();
    await expect(writeCollabRoomUpdate('unwritten', batch, abandoned)).resolves.toBe(false);
    expect(abandoned).not.toHaveBeenCalled();

    finish();
    await expect(writing).resolves.toBe(true);
    expect(done).toHaveBeenCalledWith(true);
  } finally {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
  }
});

it('does not merge an already durable batch again during same-tab reopen while compaction is pending', async () => {
  vi.useFakeTimers();
  let jobs = 0;
  vi.stubGlobal(
    'Worker',
    class {
      postMessage() {
        jobs++;
      }
      terminate() {}
    }
  );
  vi.stubGlobal('indexedDB', {});
  const room = 'reopen-during-compaction';
  const doc = new Y.Doc();
  const manager = new CollabPersistenceManager(room);
  try {
    doc.getMap('root').set('offline', 'changed');
    const update = Y.encodeStateAsUpdate(doc);
    vi.mocked(appendCollabRoomUpdate).mockResolvedValue(65);
    vi.mocked(loadCollabRoomState).mockResolvedValue(update);
    manager.enqueueUpdate(update);
    manager.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs).toBe(1);
    const restored = await restoreSessionState(room);
    expect(restored.durable).toBe(true);
    expect(restored.update).toBe(update);
  } finally {
    manager.destroy();
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    doc.destroy();
  }
});

it('backs off compaction retries when the cache worker reports failure with false', async () => {
  vi.useFakeTimers();
  let spawns = 0;
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: boolean }) => void;
      postMessage() {
        spawns += 1;
        this.onmessage?.({ data: false });
      }
      terminate() {}
    }
  );
  vi.mocked(appendCollabRoomUpdate).mockResolvedValue(65);
  try {
    expect(await writeCollabRoomUpdate('backoff-room', new Uint8Array(64))).toBe(true);
    expect(spawns).toBe(1);
    // Immediate retry within backoff window must not spawn another worker
    expect(await writeCollabRoomUpdate('backoff-room', new Uint8Array(64))).toBe(true);
    expect(spawns).toBe(1);
    // After backoff window elapses, compaction may retry
    vi.advanceTimersByTime(10_001);
    expect(await writeCollabRoomUpdate('backoff-room', new Uint8Array(64))).toBe(true);
    expect(spawns).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});
