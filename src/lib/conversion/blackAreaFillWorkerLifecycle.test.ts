import { afterEach, expect, it, vi } from 'vitest';
import type { FillRequest } from './black-fill-v2/types';
import { startBlackFillV2 } from './blackAreaFillWorkerClient';

afterEach(() => vi.unstubAllGlobals());

const request = {
  atlas: { width: 1, height: 1, rgba: new Uint8Array(4) },
  options: { targetCoverage: 1 }
} as FillRequest;

function mockWorkers(failures: Record<number, 'construct' | 'send'> = {}) {
  const started = new Map<number, SearchWorker>();
  let next = 0;
  class SearchWorker {
    readonly id = next++;
    readonly terminate = vi.fn();
    readonly postMessage = vi.fn(() => {
      if (failures[this.id] === 'send') throw new Error('Cannot start worker');
    });
    onmessage(_event: { data: unknown }) {}
    constructor() {
      if (failures[this.id] === 'construct') throw new Error('Cannot create worker');
      started.set(this.id, this);
    }
  }
  vi.stubGlobal('Worker', SearchWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 5 });
  return {
    get(id: number) {
      const worker = started.get(id);
      if (!worker) throw new Error(`Expected search lane ${id} to start`);
      return worker;
    },
    values: () => started.values()
  };
}

it('does not wait for a lane whose constructor threw', () => {
  const workers = mockWorkers({ 1: 'construct' });
  const failed = vi.fn();
  const session = startBlackFillV2(request, vi.fn(), failed);
  try {
    const first = workers.get(0);
    first.onmessage({ data: { type: 'done', result: null } });
    expect(failed).not.toHaveBeenCalled();
    const last = workers.get(2);
    last.onmessage({ data: { type: 'error', message: 'Search did not load' } });
    expect(failed).toHaveBeenCalledExactlyOnceWith('Search did not load');
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(last.terminate).toHaveBeenCalledTimes(1);
    last.onmessage({ data: { type: 'error', message: 'Late result' } });
    expect(failed).toHaveBeenCalledTimes(1);
  } finally {
    session.cancel();
  }
});

it('cleans up a failed initial message and retains a healthy lane result', () => {
  const workers = mockWorkers({ 0: 'send' });
  const failed = vi.fn();
  const best = { coveredRatio: 1, leakRatio: 0, leakSamples: 0, exposedSamples: 0, decorations: [] };
  const session = startBlackFillV2(request, vi.fn(), failed);
  try {
    expect(workers.get(0).terminate).toHaveBeenCalledTimes(1);
    workers.get(1).onmessage({ data: { type: 'error', message: 'Search unavailable' } });
    workers.get(2).onmessage({ data: { type: 'done', result: best } });
    expect(failed).not.toHaveBeenCalled();
    expect(session.stopAndApply()).toBe(best);
  } finally {
    session.cancel();
  }
});

it('reports a final error after other searches finish with no result', () => {
  const workers = mockWorkers();
  const failed = vi.fn();
  const session = startBlackFillV2(request, vi.fn(), failed);
  try {
    workers.get(0).onmessage({ data: { type: 'done', result: null } });
    workers.get(1).onmessage({ data: { type: 'done', result: null } });
    expect(failed).not.toHaveBeenCalled();
    workers.get(2).onmessage({ data: { type: 'error', message: 'Search unavailable' } });
    expect(failed).toHaveBeenCalledExactlyOnceWith('Search unavailable');
  } finally {
    session.cancel();
  }
});

it('retains an earlier search error when the last lane finishes empty', () => {
  const workers = mockWorkers();
  const failed = vi.fn();
  const session = startBlackFillV2(request, vi.fn(), failed);
  try {
    workers.get(0).onmessage({ data: { type: 'error', message: 'Search unavailable' } });
    workers.get(1).onmessage({ data: { type: 'done', result: null } });
    expect(failed).not.toHaveBeenCalled();
    workers.get(2).onmessage({ data: { type: 'done', result: null } });
    expect(failed).toHaveBeenCalledExactlyOnceWith('Search unavailable');
  } finally {
    session.cancel();
  }
});

it('fails immediately if no lane starts and terminates workers with a failed first message', () => {
  const workers = mockWorkers({ 0: 'send', 1: 'construct', 2: 'send' });
  expect(() => startBlackFillV2(request, vi.fn(), vi.fn())).toThrow('Cannot start worker');
  for (const worker of workers.values()) expect(worker.terminate).toHaveBeenCalledTimes(1);
});

it.each(['pause', 'mode'] as const)('reports total worker failure on resume via %s', kind => {
  const workers = mockWorkers({ 4: 'construct', 5: 'send', 6: 'construct' });
  const failed = vi.fn();
  const onProgress = vi.fn();
  const session = startBlackFillV2(
    {
      ...request,
      options: { ...request.options, precisionSearch: true }
    },
    onProgress,
    failed
  );
  try {
    if (kind === 'pause') session.setPaused?.(true);
    else session.setMode?.('compact');
    onProgress.mockClear();
    expect(() => {
      if (kind === 'pause') session.setPaused?.(false);
      else session.setMode?.('coverage');
    }).not.toThrow();
    expect(failed).toHaveBeenCalledExactlyOnceWith('Cannot create worker');
    expect(workers.get(0).terminate).toHaveBeenCalledTimes(1);
    expect(workers.get(5).terminate).toHaveBeenCalledTimes(1);
    expect(onProgress).not.toHaveBeenCalled();
  } finally {
    session.cancel();
  }
});
