import { afterEach, expect, it, vi } from 'vitest';
import { type RecoveryEntry, saveRecovery } from './recoveryStore';

const entry: RecoveryEntry = { room: 'local:a', source: 'a', operation: 'a:1', created: 1, changes: [] };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reports once and stops after three increasingly spaced retries', async () => {
  vi.useFakeTimers();
  const open = vi.fn(() => {
    throw new Error('offline storage');
  });
  vi.stubGlobal('indexedDB', { open });
  const warn = vi.fn();
  await saveRecovery(entry, warn);
  for (const [index, delay] of [500, 2000, 8000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(open).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(open).toHaveBeenCalledTimes(4);
  expect(warn).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds pending retries separately for each room and releases all timers', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('indexedDB', {
    open: () => {
      throw new Error('unavailable');
    }
  });
  for (let i = 0; i < 105; i++) {
    await saveRecovery({ ...entry, operation: 'a:' + i, created: i });
  }
  await saveRecovery({ ...entry, room: 'local:b' });
  expect(vi.getTimerCount()).toBe(101);
  await vi.runAllTimersAsync();
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects an oversized record without trying to open the database', async () => {
  const open = vi.fn();
  vi.stubGlobal('indexedDB', { open });
  await expect(
    saveRecovery({
      ...entry,
      changes: [
        {
          target: 'layer',
          id: 'a',
          field: 'name',
          before: '',
          after: 'a'.repeat(4 * 1024 * 1024)
        }
      ]
    })
  ).rejects.toThrow(/quota/);
  expect(open).not.toHaveBeenCalled();
});
