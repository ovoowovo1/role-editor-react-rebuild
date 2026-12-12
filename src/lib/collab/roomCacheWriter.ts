import { mergeUpdates } from 'yjs';
import { appendCollabRoomUpdate, COLLAB_CACHE_COMPACT_COUNT, loadCollabRoomState } from './indexedDbStore';

const running = new Map<string, Promise<void>>();

export type CacheWorkerJob =
  | { kind: 'merge'; updates: Uint8Array[] }
  | { kind: 'compact'; roomId: string };

function runCacheJob(job: CacheWorkerJob): Promise<Uint8Array | null> {
  let worker: Worker;
  try {
    worker = new Worker(new URL('./collabCache.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    const finish = (result: Uint8Array | null) => {
      clearTimeout(deadline);
      worker.terminate();
      resolve(result);
    };
    const deadline = setTimeout(() => finish(null), 2_000);
    worker.onmessage = event => finish(event.data instanceof Uint8Array ? event.data : null);
    worker.onerror = () => finish(null);
    worker.onmessageerror = () => finish(null);
    try { worker.postMessage(job); } catch { finish(null); }
  });
}

function requestCompaction(roomId: string): Promise<void> {
  const existing = running.get(roomId);
  if (existing) return existing;
  const completion = runCacheJob({ kind: 'compact', roomId }).then(() => undefined)
    .finally(() => running.delete(roomId));
  running.set(roomId, completion);
  return completion;
}

export function restoreCollabRoomCache(roomId: string): Promise<Uint8Array | null> {
  return loadCollabRoomState(roomId, async updates => {
    const size = updates.reduce((sum, update) => sum + update.byteLength, 0);
    if (size < 256 * 1024) return mergeUpdates(updates);
    // Keep the original buffers available when workers are restricted.
    return (await runCacheJob({ kind: 'merge', updates })) ?? mergeUpdates(updates);
  });
}

export async function writeCollabRoomUpdate(roomId: string, update: Uint8Array): Promise<boolean> {
  const count = await appendCollabRoomUpdate(roomId, update);
  if (count >= COLLAB_CACHE_COMPACT_COUNT) await requestCompaction(roomId);
  return count > 0;
}
