import { packLiveBatch } from '../../src/lib/collab/liveBatch';

interface Recipient<T> {
  socket: T;
  batch: boolean;
}

// Within each window keep each sender's latest replaceable motion. Keep
// reliable events outside the queue, including drag start, finish and sync.
export function createLiveMotionRelay<T>(
  recipients: () => Recipient<T>[],
  send: (socket: T, frame: Uint8Array) => void,
  socketCount: () => number,
  windowMs = 16,
  schedule = (run: () => void, delay: number) => {
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  }
) {
  const pending = new Map<T, Uint8Array>();
  let cancelFlush: (() => void) | undefined;

  function flush() {
    cancelFlush = undefined;
    const motions = [...pending];
    pending.clear();
    for (const { socket, batch } of recipients()) {
      const frames = motions.filter(([sender]) => sender !== socket).map(([, frame]) => frame);
      if (batch && frames.length > 1) {
        // Fit the decoder's frame size even in unusually large rooms.
        for (let i = 0; i < frames.length; i += 100) send(socket, packLiveBatch(frames.slice(i, i + 100)));
      } else {
        for (const frame of frames) send(socket, frame);
      }
    }
  }

  return {
    enqueue(sender: T, frame: Uint8Array) {
      if (socketCount() <= 2) {
        for (const { socket } of recipients()) if (socket !== sender) send(socket, frame);
        return;
      }
      // Keep cross-peer ordering tied to the newest sample.
      pending.delete(sender);
      pending.set(sender, frame);
      cancelFlush ??= schedule(flush, windowMs);
    },
    discard(sender: T) {
      pending.delete(sender);
      if (!pending.size && cancelFlush) {
        cancelFlush();
        cancelFlush = undefined;
      }
    }
  };
}
