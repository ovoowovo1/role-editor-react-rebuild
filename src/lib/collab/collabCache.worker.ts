import { mergeUpdates } from 'yjs';
import { compactCollabRoomUpdates } from './indexedDbStore';
import type { CacheWorkerJob } from './roomCacheWriter';

self.onmessage = async (event: MessageEvent<CacheWorkerJob>) => {
  const job = event.data;
  if (job.kind === 'compact') {
    await compactCollabRoomUpdates(job.roomId);
    self.postMessage(null);
  } else {
    const result = mergeUpdates(job.updates);
    self.postMessage(result, { transfer: [result.buffer] });
  }
};
