import { reportCollabError } from './collabTelemetry';
import { applyUpdate, Doc, encodeStateAsUpdate, mergeUpdates } from 'yjs';
import { compactCollabRoomUpdates } from './indexedDbStore';
import type { CacheWorkerJob } from './roomCacheWriter';

self.onmessage = async (event: MessageEvent<CacheWorkerJob>) => {
  try {
    const job = event.data;
    if (job.kind === 'compact') {
      const ok = await compactCollabRoomUpdates(job.roomId, job.minimum);
      self.postMessage(ok);
      return;
    }
    const result =
      job.kind === 'merge'
        ? mergeUpdates(job.updates)
        : (() => {
            // A no-history copy applies the same edits and collects deleted content,
            // leaving the interactive document and its Undo/Redo retention untouched.
            const copy = new Doc();
            try {
              applyUpdate(copy, job.snapshot);
              return encodeStateAsUpdate(copy, job.vector);
            } finally {
              copy.destroy();
            }
          })();
    self.postMessage(result, { transfer: [result.buffer] });
  } catch (error) {

    reportCollabError('collabCache.worker#1', error);
    self.postMessage(false);
  }
};
