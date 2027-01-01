import { afterEach, expect, it, vi } from 'vitest';
import type { FillRequest } from './black-fill-v2/types';
import { startBlackFillV2 } from './blackAreaFillWorkerClient';

afterEach(() => vi.unstubAllGlobals());

it('keeps a repair running through early previews while still forwarding newer seeds', () => {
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
  const session = startBlackFillV2(request, vi.fn(), vi.fn());
  const preview = (coveredRatio: number) => ({
    coveredRatio,
    leakRatio: 0,
    leakSamples: 0,
    exposedSamples: 0,
    spillSamples: 0,
    decorations: []
  });
  const [verifier, search] = workers;
  const coarse = (ratio: number) => search.onmessage({ data: { type: 'progress', progress: { best: preview(ratio), layouts: 1, pass: 1 } } });
  try {
    coarse(0.61);
    expect(workers).toHaveLength(3);
    const firstRepair = workers[2];
    coarse(0.68);
    coarse(0.72);
    expect(workers).toHaveLength(3);
    expect(firstRepair.terminate).not.toHaveBeenCalled();
    const forwarded = verifier.postMessage.mock.calls.flatMap(([m]) => (m.candidate ? [m.candidate.coveredRatio] : []));
    expect(forwarded).toEqual([0.61, 0.68, 0.72]);
    firstRepair.onmessage({ data: { type: 'done', result: null } });
    expect(firstRepair.terminate).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(4);

    // Once the real verifier returns a useful layout, normal repair policy resumes.
    verifier.onmessage({ data: { best: preview(0.9), stats: { mode: 'coverage' } } });
    const nextRepair = workers[3];
    coarse(0.95);
    expect(nextRepair.terminate).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(5);
  } finally {
    session.cancel();
  }
});
