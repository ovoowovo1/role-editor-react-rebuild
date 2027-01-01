import { reportCollabError } from './collabTelemetry';
import { mergeUpdates } from 'yjs';
import { appendCollabRoomUpdate, collabCacheCompactCount, loadCollabRoomState } from './indexedDbStore';

const running = new Map<string, Promise<void>>();
const compactRetryAfter = new Map<string, number>();
const COMPACT_TIMEOUT_MS = 15_000;
const COMPACT_FAILURE_BACKOFF_MS = 10_000;

export type CacheWorkerJob =
  { kind: 'merge'; updates: Uint8Array[] } | { kind: 'compact'; roomId: string; minimum: number } | { kind: 'sync'; snapshot: Uint8Array; vector: Uint8Array };

function runCacheJob(job: CacheWorkerJob, timeoutMs = 2_000, onTimeoutOrError?: () => void): Promise<Uint8Array | null> {
  let worker: Worker;
  try {
    worker = new Worker(new URL('./collabCache.worker.ts', import.meta.url), { type: 'module' });
  } catch (error) {

    reportCollabError('roomCacheWriter#1', error);
    onTimeoutOrError?.();
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: Uint8Array | null, failed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      worker.terminate();
      if (failed) onTimeoutOrError?.();
      resolve(result);
    };
    const deadline = setTimeout(() => finish(null, true), timeoutMs);
    worker.onmessage = event => {
      if (event.data === false) {
        finish(null, true);
        return;
      }
      finish(event.data instanceof Uint8Array ? event.data : null);
    };
    worker.onerror = () => finish(null, true);
    worker.onmessageerror = () => finish(null, true);
    try {
      worker.postMessage(job, job.kind === 'sync' ? [job.snapshot.buffer as ArrayBuffer] : []);
    } catch (error) {

      reportCollabError('roomCacheWriter#2', error);
      finish(null, true);
    }
  });
}

function requestCompaction(roomId: string, minimum: number): Promise<void> {
  const existing = running.get(roomId);
  if (existing) return existing;
  const retryAt = compactRetryAfter.get(roomId);
  if (retryAt !== undefined && Date.now() < retryAt) return Promise.resolve();
  let failed = false;
  const completion = runCacheJob({ kind: 'compact', roomId, minimum }, COMPACT_TIMEOUT_MS, () => {
    failed = true;
  })
    .then(() => {
      if (failed) {
        const now = Date.now();
        // A room may never be opened again after a failed worker launch.
        for (const [id, deadline] of compactRetryAfter) {
          if (deadline <= now) compactRetryAfter.delete(id);
        }
        compactRetryAfter.set(roomId, now + COMPACT_FAILURE_BACKOFF_MS);
      } else compactRetryAfter.delete(roomId);
    })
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

export async function writeCollabRoomUpdate(roomId: string, update: Uint8Array, onCommitted?: () => void): Promise<boolean> {
  const count = await appendCollabRoomUpdate(roomId, update);
  if (count > 0) onCommitted?.();
  const minimum = collabCacheCompactCount(update.byteLength);
  if (count >= minimum) await requestCompaction(roomId, minimum);
  return count > 0;
}

// Limit time spent blocking the reconnect handshake on a slow/unavailable worker.
export function tryCompactSyncUpdate(snapshot: Uint8Array, vector: Uint8Array): Promise<Uint8Array | null> {
  return runCacheJob({ kind: 'sync', snapshot, vector }, 400);
}
