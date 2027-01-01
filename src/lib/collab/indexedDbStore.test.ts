import { afterEach, expect, it, vi } from 'vitest';
import { appendCollabRoomUpdate, loadCollabRoomState, saveCollabRoomState } from './indexedDbStore';

afterEach(() => vi.unstubAllGlobals());

function stubRead(failure: 'abort' | 'transaction') {
  const close = vi.fn();
  const request: { onsuccess?: () => void; result?: unknown } = {};
  const tx: { onabort?: () => void; objectStore: () => never } = {
    objectStore: () => {
      throw new Error('force transaction abort');
    }
  };
  Object.assign(tx, { abort: () => queueMicrotask(() => tx.onabort?.()) });
  request.result = {
    close,
    transaction() {
      if (failure === 'transaction') throw new Error('database is closing');
      return tx;
    }
  };
  vi.stubGlobal('indexedDB', {
    open() {
      queueMicrotask(() => request.onsuccess?.());
      return request;
    }
  });
  return close;
}

it.each(['abort', 'transaction'] as const)('does not treat a failed cache read (%s) as an empty room', async failure => {
  const close = stubRead(failure);
  const merge = vi.fn();
  await expect(loadCollabRoomState('room', merge)).rejects.toThrow('Cannot read local room cache');
  expect(merge).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('keeps the no-IndexedDB fallback available', async () => {
  vi.stubGlobal('indexedDB', undefined);
  await expect(loadCollabRoomState('room')).resolves.toBeNull();
});

it.each([
  ['read', () => loadCollabRoomState('room'), new Error('Cannot read local room cache')],
  ['append', () => appendCollabRoomUpdate('room', Uint8Array.of(0, 0)), 0],
  ['save', () => saveCollabRoomState('room', Uint8Array.of(0, 0)), false]
] as const)('fails safely if a %s database open is stalled and closes late handles', async (_kind, access, expected) => {
  vi.useFakeTimers();
  const request: {
    onsuccess?: () => void;
    onupgradeneeded?: () => void;
    result: { close(): void; transaction(): void; createObjectStore(): void };
    transaction: { abort(): void };
  } = {
    result: { close: vi.fn(), transaction: vi.fn(), createObjectStore: vi.fn() },
    transaction: { abort: vi.fn() }
  };
  const settle = vi.fn();
  vi.stubGlobal('indexedDB', { open: () => request });
  try {
    const result = access().then(settle, settle);
    await vi.advanceTimersByTimeAsync(7999);
    expect(settle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settle).toHaveBeenCalledExactlyOnceWith(expected);
    await result;
    request.onupgradeneeded?.();
    expect(request.transaction.abort).toHaveBeenCalledTimes(1);
    expect(request.result.createObjectStore).not.toHaveBeenCalled();
    request.onsuccess?.();
    expect(request.result.close).toHaveBeenCalledTimes(1);
    expect(request.result.transaction).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('does not time out a transaction that started before the open deadline', async () => {
  vi.useFakeTimers();
  const count: { onsuccess?: () => void; result: number } = { result: 0 };
  const add = vi.fn();
  const tx: { oncomplete?: () => void; objectStore: () => unknown } = {
    objectStore: () => ({ count: () => count, add })
  };
  const request: { onsuccess?: () => void; result: { close(): void; transaction(): unknown } } = {
    result: { close: vi.fn(), transaction: () => tx }
  };
  vi.stubGlobal('indexedDB', { open: () => request });
  vi.stubGlobal('IDBKeyRange', { bound: () => ({}) });
  const settle = vi.fn();
  try {
    const result = appendCollabRoomUpdate('room', Uint8Array.of(0, 0)).then(settle, settle);
    await vi.advanceTimersByTimeAsync(7999);
    request.onsuccess?.();
    await vi.advanceTimersByTimeAsync(1);
    count.onsuccess?.();
    expect(add).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settle).not.toHaveBeenCalled();
    tx.oncomplete?.();
    await result;
    expect(settle).toHaveBeenCalledExactlyOnceWith(1);
    expect(request.result.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['error event', 'exception'] as const)('does not treat a failed database open (%s) as an empty room', async failure => {
  const open = vi.fn(() => {
    if (failure === 'exception') throw new Error('Storage temporarily unavailable');
    const request: { onerror?: () => void } = {};
    queueMicrotask(() => request.onerror?.());
    return request;
  });
  vi.stubGlobal('indexedDB', { open });
  const merge = vi.fn();
  await expect(loadCollabRoomState('room', merge)).rejects.toThrow('Cannot read local room cache');
  expect(merge).not.toHaveBeenCalled();

  // Writes retain their existing failure results, allowing the caller to retry.
  await expect(saveCollabRoomState('room', Uint8Array.of(0, 0))).resolves.toBe(false);
  await expect(appendCollabRoomUpdate('room', Uint8Array.of(0, 0))).resolves.toBe(0);
  expect(open).toHaveBeenCalledTimes(3);
});
