import { expect, it, vi } from 'vitest';
import type { FillRequest } from './black-fill-v2/types';
import { startBlackFillV2 } from './blackAreaFillWorkerClient';

it.each([
  ['pause', 0.91, false, 3],
  ['mode', 0.91, false, 3],
  ['pause', 0.95, false, 2],
  ['mode', 0.95, false, 2],
  ['pause', 0.95, true, 3],
  ['mode', 0.95, true, 3],
  ['pause', 1, true, 2]
] as const)('restores search after %s with coverage %s and white=%s', (action, coveredRatio, white, count) => {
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
    options: { precisionSearch: true, targetCoverage: 1 },
    ...(white ? { whiteCamp: 'third' } : {})
  } as FillRequest;
  const session = startBlackFillV2(request, vi.fn(), vi.fn());
  try {
    expect(workers).toHaveLength(2);
    const [verifier, firstSearch] = workers;
    verifier.onmessage({ data: { best: { coveredRatio, spillSamples: 0, decorations: [] } } });
    if (action === 'pause') {
      session.setPaused!(true);
      session.setPaused!(false);
    } else {
      session.setMode!('compact');
      session.setMode!('coverage');
    }
    expect(firstSearch.terminate).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(count);
    expect(verifier.terminate).not.toHaveBeenCalled();
    if (count === 3) expect(workers[2].postMessage).toHaveBeenCalled();
  } finally {
    session.cancel();
    vi.unstubAllGlobals();
  }
});
