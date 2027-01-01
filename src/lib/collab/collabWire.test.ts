import { afterEach, expect, it, vi } from 'vitest';
import { fetchRemoteRoomInfo } from './collabWire';

const roomId = 'ABCDEF123456';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('bounds a silent room-info response and aborts its request', async () => {
  vi.useFakeTimers();
  const abort = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init.signal;
          signal?.addEventListener(
            'abort',
            () => {
              abort();
              reject(signal.reason);
            },
            { once: true }
          );
        })
    )
  );
  const settled = vi.fn();
  const result = fetchRemoteRoomInfo(roomId).then(settled);
  await vi.advanceTimersByTimeAsync(4999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(abort).toHaveBeenCalledTimes(1);
  await result;
  expect(settled).toHaveBeenCalledWith({ status: 'unreachable' });
  expect(vi.getTimerCount()).toBe(0);
});

it('clears the room-info deadline without aborting a verified response', async () => {
  vi.useFakeTimers();
  const abort = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      init.signal!.addEventListener('abort', abort, { once: true });
      return Response.json({ exists: true, hasPassword: true });
    })
  );
  await expect(fetchRemoteRoomInfo(roomId)).resolves.toEqual({ status: 'ok', hasPassword: true });
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(abort).not.toHaveBeenCalled();
});
