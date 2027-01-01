import { expect, it, vi } from 'vitest';
import { FULL_SYNC_BURST_MS, FullSyncReplyCache } from './fullSyncReplyCache';

it('holds only one bounded reply and never returns it for a different document', () => {
  vi.useFakeTimers();
  try {
    const cache = new FullSyncReplyCache();
    const first = {},
      second = {};
    const frameA = new Uint8Array(256 * 1024),
      frameB = new Uint8Array(1536 * 1024);
    cache.set(first, frameA, 0);
    expect(cache.get(first, 1)).toBe(frameA);
    expect(cache.get(second, 1)).toBeUndefined();
    cache.set(second, new Uint8Array(1536 * 1024 + 1), 1);
    cache.set(second, new Uint8Array(256 * 1024 - 1), 1);
    expect(cache.get(first, 1)).toBe(frameA);
    vi.advanceTimersByTime(1);
    cache.set(second, frameB, 1);
    expect(cache.get(first, 2)).toBeUndefined();
    cache.invalidate(first);
    vi.advanceTimersByTime(FULL_SYNC_BURST_MS - 1);
    expect(cache.get(second, FULL_SYNC_BURST_MS)).toBe(frameB);
    vi.advanceTimersByTime(1);
    expect(cache.get(second, FULL_SYNC_BURST_MS + 1)).toBeUndefined();
    cache.set(first, frameA, FULL_SYNC_BURST_MS + 1);
    cache.invalidate(first);
    expect(cache.get(first, FULL_SYNC_BURST_MS + 2)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
