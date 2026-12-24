export const FULL_SYNC_BURST_MS = 2000;
const MIN_CACHED_BYTES = 256 * 1024;
const MAX_CACHED_BYTES = 1536 * 1024;

type CachedReply = {
  doc: WeakRef<object>;
  bytes: Uint8Array;
  expires: number;
};

// One entry per Worker isolate. Key by the actual live document, not a room
// identifier that could survive an eviction or reconnect.
export class FullSyncReplyCache {
  private entry: CachedReply | null = null;
  private ticket = 0;

  get(doc: object, now: number): Uint8Array | undefined {
    const entry = this.entry;
    if (!entry) return;
    if (now >= entry.expires) {
      this.entry = null;
      return;
    }
    if (entry.doc.deref() === doc) return entry.bytes;
  }

  set(doc: object, bytes: Uint8Array, now: number): void {
    if (bytes.byteLength < MIN_CACHED_BYTES || bytes.byteLength > MAX_CACHED_BYTES) return;
    const ticket = ++this.ticket;
    this.entry = { doc: new WeakRef(doc), bytes, expires: now + FULL_SYNC_BURST_MS };
    // Do not capture the frame or its owner in an outstanding timer.
    setTimeout(() => {
      if (ticket === this.ticket) this.entry = null;
    }, FULL_SYNC_BURST_MS);
  }

  invalidate(doc: object): void {
    if (this.entry?.doc.deref() === doc) this.entry = null;
  }
}

export const fullSyncReplyCache = new FullSyncReplyCache();
