import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_BATCH, unpackLiveBatch } from '../../src/lib/collab/liveBatch';
import { createLiveMotionRelay } from './liveMotionRelay';

const move = (client: number, seq = 1) => Uint8Array.of(3, client, seq, 1);

describe('live collaboration relay', () => {
  afterEach(() => vi.useRealTimers());

  it('forwards one packet to each capable client for 16 simultaneous cursors', () => {
    vi.useFakeTimers();
    const peers = Array.from({ length: 16 }, (_, socket) => ({ socket, batch: true }));
    const send = vi.fn<(socket: number, frame: Uint8Array) => void>();
    const relay = createLiveMotionRelay(
      () => peers,
      send,
      () => peers.length
    );
    for (const { socket } of peers) relay.enqueue(socket, move(socket));
    relay.enqueue(0, move(0, 2));
    vi.advanceTimersByTime(16);
    // Previously one send per sender-recipient pair, or 240 sends.
    expect(send).toHaveBeenCalledTimes(16);
    for (const [socket, frame] of send.mock.calls) {
      expect(frame[0]).toBe(LIVE_BATCH);
      const moves = unpackLiveBatch(frame.subarray(1));
      expect(moves).toHaveLength(15);
      expect(moves.some(item => item[1] === socket)).toBe(false);
      if (socket !== 0) expect(moves.at(-1)).toEqual(move(0, 2));
    }
  });

  it('discards queued movement on finish and retains plain frames for older clients', () => {
    vi.useFakeTimers();
    const peers = [
      { socket: 1, batch: true },
      { socket: 2, batch: true },
      { socket: 3, batch: false }
    ];
    const send = vi.fn<(socket: number, frame: Uint8Array) => void>();
    const relay = createLiveMotionRelay(
      () => peers,
      send,
      () => peers.length
    );
    relay.enqueue(1, move(1));
    relay.enqueue(2, move(2));
    relay.discard(1);
    vi.advanceTimersByTime(16);
    expect(send.mock.calls).toEqual([
      [1, move(2)],
      [3, move(2)]
    ]);
  });

  it('sends immediately in a two-client room', () => {
    const send = vi.fn();
    const relay = createLiveMotionRelay(
      () => [
        { socket: 1, batch: true },
        { socket: 2, batch: true }
      ],
      send,
      () => 2
    );
    relay.enqueue(1, move(1));
    expect(send).toHaveBeenCalledWith(2, move(1));
  });

  it('discards stale queued frames when a room shrinks to two sockets', () => {
    vi.useFakeTimers();
    let peers = [
      { socket: 1, batch: true },
      { socket: 2, batch: true },
      { socket: 3, batch: true }
    ];
    const send = vi.fn<(socket: number, frame: Uint8Array) => void>();
    const relay = createLiveMotionRelay(
      () => peers,
      send,
      () => peers.length
    );

    relay.enqueue(1, move(1, 1));
    // Room shrinks to 2 sockets before the 16ms window flushes.
    peers = [
      { socket: 1, batch: true },
      { socket: 2, batch: true }
    ];
    relay.enqueue(1, move(1, 2));
    expect(send.mock.calls).toEqual([[2, move(1, 2)]]);

    vi.advanceTimersByTime(16);
    // Older move(1, 1) must never flush after newer move(1, 2).
    expect(send.mock.calls).toEqual([[2, move(1, 2)]]);
  });
});
