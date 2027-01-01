import { afterEach, expect, it, vi } from 'vitest';
import { startBlackFillV2 } from './blackAreaFillWorkerClient';
import type { FillRequest } from './black-fill-v2/types';

afterEach(() => vi.unstubAllGlobals());

it('keeps the displayed pause state consistent with the latest user request', () => {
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
  const onProgress = vi.fn();
  const session = startBlackFillV2(request, onProgress, vi.fn());
  const [verifier] = workers;
  const stats = (paused: boolean) => verifier.onmessage({ data: { revision: 0, stats: { mode: 'coverage', paused } } });
  const displayed = () => onProgress.mock.lastCall?.[0].precision.paused;
  try {
    stats(false);
    expect(displayed()).toBe(false);
    session.setPaused?.(true);
    expect(verifier.postMessage).toHaveBeenLastCalledWith({ control: 'pause' });
    expect(displayed()).toBe(true);
    stats(false); // A progress packet queued before the worker received Pause.
    expect(displayed()).toBe(true);
    session.setPaused?.(false);
    expect(verifier.postMessage).toHaveBeenLastCalledWith({ control: 'resume' });
    stats(true);
    expect(displayed()).toBe(false);
  } finally {
    session.cancel();
  }
});
