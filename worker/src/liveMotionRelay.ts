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

  function packChunks(frames: Uint8Array[]): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    // Fit the decoder's frame size even in unusually large rooms.
    for (let i = 0; i < frames.length; i += 100) chunks.push(packLiveBatch(frames.slice(i, i + 100)));
    return chunks;
  }

  function flush() {
    cancelFlush = undefined;
    const motions = [...pending];
    const senders = new Set(pending.keys());
    pending.clear();
    let allFrames: Uint8Array[] | undefined;
    let allBatched: Uint8Array[] | undefined;
    for (const { socket, batch } of recipients()) {
      if (!senders.has(socket)) {
        allFrames ??= motions.map(([, frame]) => frame);
        if (batch && allFrames.length > 1) {
          allBatched ??= packChunks(allFrames);
          for (const chunk of allBatched) send(socket, chunk);
        } else {
          for (const frame of allFrames) send(socket, frame);
        }
        continue;
      }
      const frames = motions.filter(([sender]) => sender !== socket).map(([, frame]) => frame);
      if (batch && frames.length > 1) {
        for (const chunk of packChunks(frames)) send(socket, chunk);
      } else {
        for (const frame of frames) send(socket, frame);
      }
    }
  }

  function discardSender(sender: T) {
    pending.delete(sender);
    if (!pending.size && cancelFlush) {
      cancelFlush();
      cancelFlush = undefined;
    }
  }

  return {
    enqueue(sender: T, frame: Uint8Array) {
      if (socketCount() <= 2) {
        discardSender(sender);
        for (const { socket } of recipients()) if (socket !== sender) send(socket, frame);
        return;
      }
      // Keep cross-peer ordering tied to the newest sample.
      pending.delete(sender);
      pending.set(sender, frame);
      cancelFlush ??= schedule(flush, windowMs);
    },
    discard: discardSender
  };
}
