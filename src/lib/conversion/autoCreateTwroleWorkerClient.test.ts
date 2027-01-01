import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutoCreateTwroleCheckpoint, AutoCreateTwroleResult } from './autoCreateTwrole';
import { isAutoCreateTwroleStoppedError } from './autoCreateTwrole';
import { runAutoCreateTwroleInWorker } from './autoCreateTwroleWorkerClient';

const result: AutoCreateTwroleResult = {
  decorations: [
    {
      id: 'deco_1',
      code: 'deco_code',
      assetId: 'asset_1',
      name: 'Stopped deco',
      x: 1,
      y: 2,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    }
  ],
  exportJson: { deco: [{ c: 'deco_code', x: 1, y: 2, sx: 1, sy: 1, r: 0 }] },
  previewDataUrl: 'data:image/png;base64,stub',
  targetWidth: 16,
  targetHeight: 16,
  sourceWidth: 16,
  sourceHeight: 16,
  sourceCount: 1,
  insertScale: 1,
  mse: 0.1,
  accepted: 1,
  rejected: 0,
  pruned: 0,
  replaced: 0,
  warnings: []
};

const checkpoint: AutoCreateTwroleCheckpoint = {
  progress: {
    stage: 'run',
    step: 1,
    total: 10,
    mse: 0.1,
    active: 1,
    accepted: 1,
    rejected: 0,
    pruned: 0,
    replaced: 0,
    message: 'stopped'
  },
  result,
  snapshot: {
    version: 1,
    targetWidth: 16,
    targetHeight: 16,
    sourceWidth: 16,
    sourceHeight: 16,
    sourceCount: 1,
    sourceSignature: 'asset_1:deco_code',
    settingsSignature: 'test-settings',
    experienceState: '{"version":1,"source_stats":{},"color_stats":{}}',
    step: 1,
    totalSteps: 10,
    finalPruneStep: 0,
    seed: 123,
    rngState: 456,
    rngSpareNormal: null,
    accepted: 1,
    rejected: 0,
    pruned: 0,
    replaced: 0,
    mse: 0.1,
    tiles: [],
    warnings: []
  }
};

describe('autoCreateTwrole worker client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['start', 'decode', 'abort'])('cleans up exactly once after %s failure', async mode => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const terminate = vi.fn();
    class FakeWorker {
      terminate = terminate;
      onmessageerror?: () => void;
      postMessage() {
        if (mode === 'start') throw new Error('clone failed');
        if (mode === 'decode') this.onmessageerror?.();
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('createImageBitmap', vi.fn());
    const controller = new AbortController();
    const run = runAutoCreateTwroleInWorker({
      targetFile: {} as File,
      decoOptions: [],
      settings: { tiles: 10 },
      signal: controller.signal
    });
    const failure = expect(run).rejects.toThrow(mode === 'start' ? /clone failed/ : mode === 'decode' ? /decode/ : /aborted/);
    controller.abort();
    if (mode === 'abort') expect(terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await failure;
    expect(terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an already aborted request without constructing a worker', async () => {
    const worker = vi.fn();
    vi.stubGlobal('Worker', worker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('createImageBitmap', vi.fn());
    const run = runAutoCreateTwroleInWorker({
      targetFile: {} as File,
      decoOptions: [],
      settings: { tiles: 10 },
      signal: AbortSignal.abort()
    });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker).not.toHaveBeenCalled();
  });

  it.each(['progress', 'checkpoint'])('terminates when the %s callback throws', async type => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const terminate = vi.fn();
    class FakeWorker {
      terminate = terminate;
      onmessage?: (event: MessageEvent) => void;
      postMessage({ id }: { id: string }) {
        queueMicrotask(() =>
          this.onmessage?.(
            new MessageEvent('message', {
              data: { id, type, progress: { stage: 'final' }, checkpoint: {} }
            })
          )
        );
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('createImageBitmap', vi.fn());
    const fail = () => {
      throw new Error('callback failed');
    };
    await expect(
      runAutoCreateTwroleInWorker({
        targetFile: {} as File,
        decoOptions: [],
        settings: { tiles: 10 },
        onProgress: fail,
        onCheckpoint: fail
      })
    ).rejects.toThrow('callback failed');
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('preserves stopped result and checkpoint from the worker', async () => {
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;

      constructor(_url: URL, _options: WorkerOptions) {}

      postMessage(message: { type: string; id: string }): void {
        if (message.type !== 'abort') return;
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              type: 'stopped',
              id: message.id,
              result,
              checkpoint
            }
          } as MessageEvent);
        });
      }

      terminate(): void {}
    }

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('createImageBitmap', vi.fn());
    const controller = new AbortController();
    const onCheckpoint = vi.fn();

    const run = runAutoCreateTwroleInWorker({
      targetFile: {} as File,
      decoOptions: [],
      settings: { tiles: 10 },
      signal: controller.signal,
      onCheckpoint
    });
    controller.abort();

    await expect(run).rejects.toSatisfy((error: unknown) => {
      expect(isAutoCreateTwroleStoppedError(error)).toBe(true);
      if (!isAutoCreateTwroleStoppedError(error)) return false;
      expect(error.result).toBe(result);
      expect(error.checkpoint).toBe(checkpoint);
      return true;
    });
    expect(onCheckpoint).toHaveBeenCalledWith(checkpoint);
  });

  it('does not publish the same terminal checkpoint twice', async () => {
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;

      constructor(_url: URL, _options: WorkerOptions) {}

      postMessage(message: { type: string; id: string }): void {
        if (message.type !== 'abort') return;
        queueMicrotask(() => {
          this.onmessage?.({ data: { type: 'checkpoint', id: message.id, checkpoint } } as MessageEvent);
          this.onmessage?.({
            data: { type: 'stopped', id: message.id, result, checkpoint }
          } as MessageEvent);
        });
      }

      terminate(): void {}
    }

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('createImageBitmap', vi.fn());
    const controller = new AbortController();
    const onCheckpoint = vi.fn();

    const run = runAutoCreateTwroleInWorker({
      targetFile: {} as File,
      decoOptions: [],
      settings: { tiles: 10 },
      signal: controller.signal,
      onCheckpoint
    });
    controller.abort();

    await expect(run).rejects.toSatisfy((error: unknown) => isAutoCreateTwroleStoppedError(error));
    expect(onCheckpoint).toHaveBeenCalledTimes(1);
    expect(onCheckpoint).toHaveBeenCalledWith(checkpoint);
  });
});
