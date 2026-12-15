import * as Y from 'yjs';
import { base64ToBytes, bytesToBase64 } from './collabFrameProtocol';
import { restoreCollabRoomCache, writeCollabRoomUpdate } from './roomCacheWriter';

export const IDB_ORIGIN = 'idb-cache';
const IDB_SAVE_DEBOUNCE_MS = 450;
const IDB_RETRY_MAX_MS = 30_000;

// Leaving a room starts a final asynchronous save. A new session in the
// same tab can read the preceding snapshot before that save or retry commits.
const pendingRoomWrites = new Map<string, Set<Uint8Array>>();
const reloadKey = (roomId: string) => 'tw-collab-pending:' + roomId;

function readReloadUpdate(roomId: string): string | null {
  try {
    return sessionStorage.getItem(reloadKey(roomId));
  } catch {
    return null;
  }
}

export async function restoreSessionState(roomId: string): Promise<Uint8Array | null> {
  const pending = [...(pendingRoomWrites.get(roomId) ?? [])];
  const cached = await restoreCollabRoomCache(roomId);
  if (!pending.length) return cached;
  // Yjs updates are idempotent if a write completed during the read.
  return Y.mergeUpdates(cached ? [cached, ...pending] : pending);
}

export class CollabPersistenceManager {
  private readonly roomId: string;
  private idbUpdates: Uint8Array[] = [];
  private idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
  private idbSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(roomId: string) {
    this.roomId = roomId;
  }

  applyCachedAndReloadCheckpoint(doc: Y.Doc, cached: Uint8Array | null): void {
    if (cached?.length) Y.applyUpdate(doc, cached, IDB_ORIGIN);
    const checkpoint = readReloadUpdate(this.roomId);
    if (!checkpoint) return;
    const update = base64ToBytes(checkpoint);
    Y.applyUpdate(doc, update, IDB_ORIGIN);
    void writeCollabRoomUpdate(this.roomId, update)
      .then((saved) => {
        if (saved && readReloadUpdate(this.roomId) === checkpoint) {
          sessionStorage.removeItem(reloadKey(this.roomId));
        }
      })
      .catch(() => {
        /* Keep the checkpoint for the next reload. */
      });
  }

  enqueueUpdate(update: Uint8Array): void {
    if (typeof indexedDB === 'undefined') return;
    this.idbUpdates.push(update);
    this.scheduleSave();
  }

  flush(): void {
    if (!this.idbUpdates.length) return;
    const updates = this.idbUpdates;
    this.idbUpdates = [];
    const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
    const pending = pendingRoomWrites.get(this.roomId) ?? new Set<Uint8Array>();
    pendingRoomWrites.set(this.roomId, pending);
    pending.add(update);
    void this.persistUpdate(update).finally(() => {
      pending.delete(update);
      if (!pending.size) pendingRoomWrites.delete(this.roomId);
    });
  }

  checkpointForReload(): void {
    const updates = [...(pendingRoomWrites.get(this.roomId) ?? []), ...this.idbUpdates];
    if (!updates.length) return;
    try {
      const prior = readReloadUpdate(this.roomId);
      if (prior) updates.push(base64ToBytes(prior));
      sessionStorage.setItem(reloadKey(this.roomId), bytesToBase64(Y.mergeUpdates(updates)));
    } catch {
      // Storage may be unavailable or full. Still attempt the normal IDB flush.
    }
  }

  destroy(): void {
    if (this.idbSaveTimer) {
      clearTimeout(this.idbSaveTimer);
      this.idbSaveTimer = null;
    }
    this.destroyed = true;
    this.flush();
  }

  private async persistUpdate(update: Uint8Array): Promise<void> {
    // A write can finish after leaving the room. Retry the captured bytes
    // once without reading the destroyed document or waiting for a new edit.
    const save = () => writeCollabRoomUpdate(this.roomId, update).catch(() => false);
    if (await save()) {
      this.idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
      return;
    }
    if (!this.destroyed) await new Promise((resolve) => setTimeout(resolve, IDB_SAVE_DEBOUNCE_MS));
    if (await save()) {
      this.idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
      return;
    }
    if (this.destroyed) return;
    this.idbUpdates.unshift(update);
    // An idle editor will not otherwise schedule another attempt. Back off
    // on persistent failures so disabled or full storage cannot spin.
    this.idbRetryDelayMs = Math.min(this.idbRetryDelayMs * 2, IDB_RETRY_MAX_MS);
    this.scheduleSave(this.idbRetryDelayMs);
  }

  private scheduleSave(delayMs = IDB_SAVE_DEBOUNCE_MS): void {
    if (this.idbSaveTimer) return;
    this.idbSaveTimer = setTimeout(() => {
      this.idbSaveTimer = null;
      if (!this.destroyed) this.flush();
    }, delayMs);
  }
}
