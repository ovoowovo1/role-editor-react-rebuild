import { afterEach, expect, it, vi } from 'vitest';
import { startBlackFillV2 } from './blackAreaFillWorkerClient';
import type { FillRequest } from './black-fill-v2/types';

afterEach(() => vi.unstubAllGlobals());

it('does not stop the resumed coverage search on a queued compact status', () => {
  const workers: FillWorker[] = [];
  class FillWorker {
    constructor() {
      workers.push(this);
    }
    postMessage = vi.fn();
    terminate = vi.fn();
    onmessage = vi.fn();
  }
  vi.stubGlobal('Worker', FillWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
  const request = {
    atlas: { width: 1, height: 1, rgba: new Uint8Array(4) },
    options: { precisionSearch: true, targetCoverage: 1 }
  } as FillRequest;
  const progress = vi.fn();
  const session = startBlackFillV2(request, progress, vi.fn());
  try {
    const [verifier, originalSearch] = workers;
    verifier.onmessage({
      data: { revision: 0, stats: { mode: 'coverage' }, best: { coveredRatio: 0.91, spillSamples: 0, decorations: [] } }
    });
    session.setMode?.('compact');
    expect(originalSearch.terminate).toHaveBeenCalledTimes(1);
    session.setMode?.('coverage');
    expect(workers).toHaveLength(3);
    const resumedSearch = workers[2];

    // The worker already queued this status before consuming the coverage command.
    verifier.onmessage({ data: { revision: 1, stats: { mode: 'compact', attempts: 3 } } });
    expect(resumedSearch.terminate).not.toHaveBeenCalled();
    expect(progress.mock.lastCall?.[0].precision.mode).toBe('coverage');
    verifier.onmessage({ data: { revision: 2, stats: { mode: 'coverage', attempts: 4 } } });
    expect(resumedSearch.terminate).not.toHaveBeenCalled();

    // Auto compaction for the current mode command still stops the coarse search.
    verifier.onmessage({ data: { revision: 2, stats: { mode: 'compact', attempts: 5 } } });
    expect(resumedSearch.terminate).toHaveBeenCalledTimes(1);
    expect(progress.mock.lastCall?.[0].precision.mode).toBe('compact');
  } finally {
    session.cancel();
  }
});
