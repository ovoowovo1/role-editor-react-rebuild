import { reportCollabError } from './collabTelemetry';
import * as Y from 'yjs';
import { equalBytes } from './byteEquality';
import { bytesToBase64 } from './collabFrameProtocol';
import {
  clearClosingCheckpoints,
  decodeStoredCheckpoint,
  readClosingCheckpoints,
  saveClosingCheckpoint,
  type ClosingCheckpointReceipt
} from './closingCheckpoint';
import { restoreCollabRoomCache, writeCollabRoomUpdate } from './roomCacheWriter';
import { hasPendingStoreState } from './yjsInternals';

export const IDB_ORIGIN = 'idb-cache';
const IDB_SAVE_DEBOUNCE_MS = 450;
const IDB_RETRY_MAX_MS = 30_000;
const MAX_EXIT_PERSIST_RETRIES = 12;
// Start very large disk writes immediately; medium edits still batch.
const IMMEDIATE_DISK_WRITE_BYTES = 3 * 1024 * 1024;

// Leaving a room starts a final asynchronous save. A new session in the
// same tab can read the preceding snapshot before that save or retry commits.
const pendingRoomWrites = new Map<string, Set<Uint8Array>>();
const reloadKey = (roomId: string) => 'tw-collab-pending:' + roomId;

function readReloadUpdate(roomId: string): string | null {
  try {
    return sessionStorage.getItem(reloadKey(roomId));
  } catch (error) {

    reportCollabError('collabPersistence#1', error);
    return null;
  }
}

export type RestoredSessionState = {
  update: Uint8Array | null;
  durable: boolean;
};

export async function restoreSessionState(roomId: string): Promise<RestoredSessionState> {
  const pending = [...(pendingRoomWrites.get(roomId) ?? [])];
  const cached = await restoreCollabRoomCache(roomId);
  if (!pending.length) return { update: cached, durable: true };
  // Yjs updates are idempotent if a write completed during the read.
  return { update: Y.mergeUpdates(cached ? [cached, ...pending] : pending), durable: false };
}

export class CollabPersistenceManager {
  private readonly roomId: string;
  private idbUpdates: Uint8Array[] = [];
  // Allocated only for restored checkpoints, not ordinary edits.
  private recoveryCallbacks?: Map<Uint8Array, () => void>;
  private recoverySources?: Map<string, string>;
  private queuedCheckpoint: { batch: Uint8Array[]; count: number; encoded: string } | undefined;
  private idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
  private idbSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private inFlightWrites = 0;
  private unsharedExitWrites = 0;
  private guardingExit = false;

  private readonly guardExit = (event: BeforeUnloadEvent): void => {
    if (this.unsharedExitWrites > 0) {
      // A destroyed room cannot rely on sessionStorage surviving tab close.
      if (this.checkpointForReload(true, true)) return;
    } else if (this.checkpointForReload()) {
      // A recovered same-tab checkpoint is not a safe close backup until it
      // can be shared or has actually reached disk. Reload vs close is unknown.
      const recovered = this.recoverySources?.get(reloadKey(this.roomId));
      if (!recovered || saveClosingCheckpoint(this.roomId, recovered)) return;
    }
    if (typeof indexedDB !== 'undefined') this.flush();
    // Let the browser warn rather than silently discard unsaved edits.
    event.preventDefault();
    event.returnValue = true;
  };

  private refreshExitGuard(): void {
    if (typeof window === 'undefined') return;
    // Even a tiny checkpoint can exceed the remaining storage quota.
    // Listen only while this manager owns unsaved edits, including writes
    // that outlive the room. A successful backup lets navigation proceed.
    const shouldGuard = this.idbUpdates.length > 0 || this.inFlightWrites > 0;
    if (shouldGuard !== this.guardingExit) {
      this.guardingExit = shouldGuard;
      if (shouldGuard) window.addEventListener('beforeunload', this.guardExit);
      else window.removeEventListener('beforeunload', this.guardExit);
    }
  }

  constructor(roomId: string) {
    this.roomId = roomId;
  }

  private collectPendingCheckpoints() {
    const reload = reloadKey(this.roomId);
    const stored = readReloadUpdate(this.roomId);
    // A reconnect can re-read the same records while a recovery is still pending.
    const checkpoint = this.recoverySources?.get(reload) === stored ? null : stored;
    const closing = readClosingCheckpoints(this.roomId).filter(record => this.recoverySources?.get(record.key) !== record.encoded);
    const updates = closing.map(record => record.update);
    let recoveredSameTab = false;
    if (checkpoint && !closing.some(record => record.encoded === checkpoint)) {
      const update = decodeStoredCheckpoint(checkpoint);
      if (update) {
        updates.push(update);
        recoveredSameTab = true;
      } else this.clearReloadCheckpoint(checkpoint);
    }
    return { reload, checkpoint, closing, updates, recoveredSameTab };
  }

  applyCachedAndReloadCheckpoint(doc: Y.Doc, cached: RestoredSessionState | null): void {
    const canCheckDuplicate = cached?.durable === true && doc.store.clients.size === 0 && !hasPendingStoreState(doc);
    if (cached?.update?.length) Y.applyUpdate(doc, cached.update, IDB_ORIGIN);
    const { reload, checkpoint, closing, updates, recoveredSameTab } = this.collectPendingCheckpoints();
    if (!updates.length) return;
    const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
    let recoveryBackup: ClosingCheckpointReceipt | undefined;
    const clear = () => {
      if (checkpoint) {
        this.clearReloadCheckpoint(checkpoint);
        this.clearRecoverySource(reload, checkpoint);
      }
      const records = recoveryBackup ? [...closing, recoveryBackup] : closing;
      clearClosingCheckpoints(records);
      for (const { key, encoded } of records) this.clearRecoverySource(key, encoded);
    };
    if (canCheckDuplicate) {
      // An earlier tab may already have saved this update. Only count an
      // unchanged apply when the starting document came entirely from IDB.
      // Unresolved structs or deletions may not emit an update event yet.
      let changed = false;
      const markChanged = () => {
        changed = true;
      };
      doc.on('update', markChanged);
      try {
        Y.applyUpdate(doc, update, IDB_ORIGIN);
      } finally {
        doc.off('update', markChanged);
      }
      if (!changed && !hasPendingStoreState(doc)) {
        clear();
        return;
      }
    } else {
      Y.applyUpdate(doc, update, IDB_ORIGIN);
    }

    // Reopening may have recovered an edit that is not yet durable and exists
    // only in this tab. Preserve the bounded cross-tab backup now, before an
    // asynchronous disk write or a second tab close without a new edit.
    if (recoveredSameTab && checkpoint) recoveryBackup = saveClosingCheckpoint(this.roomId, checkpoint);
    this.recoverySources ??= new Map();
    const sources = this.recoverySources;
    if (checkpoint) sources.set(reload, checkpoint);
    for (const { key, encoded } of closing) sources.set(key, encoded);
    if (recoveryBackup) sources.set(recoveryBackup.key, recoveryBackup.encoded);
    // Persist recovery through the same guarded queue and retry path as edits.
    // Keep exact receipt cleanup attached to the captured bytes across retries.
    this.rememberRecoveryCallback(update, clear);
    this.idbUpdates.push(update);
    this.flush();
  }

  private clearRecoverySource(key: string, encoded: string): void {
    if (this.recoverySources?.get(key) === encoded) this.recoverySources.delete(key);
  }

  private rememberRecoveryCallback(update: Uint8Array, callback: () => void): void {
    this.recoveryCallbacks ??= new Map();
    this.recoveryCallbacks.set(update, callback);
  }

  private takeRecoveryCallbacks(updates: Uint8Array[]): (() => void) | undefined {
    const pending = this.recoveryCallbacks;
    if (!pending?.size) return;
    const callbacks: (() => void)[] = [];
    for (const update of updates) {
      const callback = pending.get(update);
      if (!callback) continue;
      pending.delete(update);
      callbacks.push(callback);
    }
    if (callbacks.length === 1) return callbacks[0];
    if (callbacks.length > 1)
      return () => {
        for (const callback of callbacks) callback();
      };
  }

  private clearReloadCheckpoint(checkpoint: string): void {
    try {
      // Do not clear a checkpoint replaced while a write was pending.
      if (readReloadUpdate(this.roomId) === checkpoint) {
        sessionStorage.removeItem(reloadKey(this.roomId));
      }
    } catch (error) {

      reportCollabError('collabPersistence#2', error);
      /* Storage can become unavailable between read and clear. */
    }
  }

  enqueueUpdate(update: Uint8Array): void {
    // Even without IndexedDB, pagehide and room exit use this queue to
    // preserve edits in the Web Storage fallback.
    this.idbUpdates.push(update);
    const shouldFlush = update.byteLength >= IMMEDIATE_DISK_WRITE_BYTES;
    this.refreshExitGuard();
    if (typeof indexedDB === 'undefined') return;
    if (shouldFlush) this.flush();
    else this.scheduleSave();
  }

  flush(): void {
    if (!this.idbUpdates.length) return;
    const updates = this.idbUpdates;
    const receipt = this.queuedCheckpoint;
    this.queuedCheckpoint = undefined;
    this.idbUpdates = [];
    // The queue grows only by push/unshift until it is drained. A matching
    // queue and length certify exactly the batch saved at pagehide.
    const checkpoint = receipt?.batch === updates && receipt.count === updates.length ? receipt.encoded : undefined;
    const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
    const onSaved = this.takeRecoveryCallbacks(updates);
    if (this.destroyed && typeof indexedDB === 'undefined' && (checkpoint || this.saveReloadCheckpoint([update]))) return;
    const pending = pendingRoomWrites.get(this.roomId) ?? new Set<Uint8Array>();
    pendingRoomWrites.set(this.roomId, pending);
    pending.add(update);
    this.inFlightWrites += 1;
    this.refreshExitGuard();
    const releasePending = () => {
      if (!pending.delete(update)) return;
      this.inFlightWrites -= 1;
      if (!pending.size) pendingRoomWrites.delete(this.roomId);
      this.refreshExitGuard();
    };
    // Leave no duplicate buffer for a restore that starts after the IDB commit,
    // even if the writer is still waiting for its optional compaction worker.
    void this.persistUpdate(update, releasePending, checkpoint, onSaved).finally(releasePending);
  }

  checkpointForReload(shareWithNextTab = false, requireShared = false): boolean {
    this.queuedCheckpoint = undefined;
    const pending = pendingRoomWrites.get(this.roomId);
    const batch = this.idbUpdates;
    if (!pending?.size && !batch.length) {
      // The previous recovery write may still have failed. If shared storage
      // was unavailable then, the final pagehide is another chance to copy it.
      if (shareWithNextTab) {
        const checkpoint = readReloadUpdate(this.roomId);
        const shared = checkpoint && decodeStoredCheckpoint(checkpoint) ? saveClosingCheckpoint(this.roomId, checkpoint) : undefined;
        if (requireShared) return Boolean(shared);
      }
      return !requireShared;
    }
    const receipt = this.saveReloadCheckpoint([...(pending ?? []), ...batch], shareWithNextTab);
    // An older, in-flight, or cross-tab fallback may contain unrelated edits.
    if (receipt && !receipt.mergedPrior && !pending?.size && !shareWithNextTab) {
      this.queuedCheckpoint = { batch, count: batch.length, encoded: receipt.encoded };
    }
    return requireShared ? Boolean(receipt?.shared) : receipt !== undefined;
  }

  private saveReloadCheckpoint(updates: Uint8Array[], shareWithNextTab = false) {
    if (!updates.length) return;
    try {
      const stored = readReloadUpdate(this.roomId);
      const prior = stored ? decodeStoredCheckpoint(stored) : null;
      // Re-encoding identical updates can reorder delete-set records and
      // consume another shared checkpoint slot for the same logical edit.
      if (prior && !(updates.length === 1 && equalBytes(updates[0], prior))) updates.push(prior);
      const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
      const encoded = bytesToBase64(update);
      const shared = shareWithNextTab ? saveClosingCheckpoint(this.roomId, encoded) : undefined;
      try {
        sessionStorage.setItem(reloadKey(this.roomId), encoded);
      } catch (error) {

        reportCollabError('collabPersistence#3', error);
        if (!shared) return;
      }
      return { encoded, mergedPrior: Boolean(prior), shared };
    } catch (error) {

      reportCollabError('collabPersistence#4', error);
      // Session storage can be unavailable or full independently of IDB.
    }
  }

  destroy(): void {
    if (this.idbSaveTimer) {
      clearTimeout(this.idbSaveTimer);
      this.idbSaveTimer = null;
    }
    this.destroyed = true;
    this.flush();
    this.refreshExitGuard();
  }

  private async persistDestroyedUpdate(update: Uint8Array, save: () => Promise<boolean>): Promise<{ saved: boolean; exitCheckpoint?: string }> {
    // A failed checkpoint must not discard the last unsaved update.
    // Same-tab storage alone is not safe after leaving, regardless of
    // whether the bytes originated from an edit or a restored checkpoint.
    const fallback = this.saveReloadCheckpoint([update], true);
    if (fallback?.shared) return { saved: false };
    const exitCheckpoint = fallback && (!fallback.mergedPrior || fallback.encoded === bytesToBase64(update)) ? fallback.encoded : undefined;
    let delay = IDB_SAVE_DEBOUNCE_MS;
    let attempts = 0;
    let saved = false;
    this.unsharedExitWrites += 1;
    try {
      while (!saved && attempts < MAX_EXIT_PERSIST_RETRIES) {
        attempts += 1;
        delay = Math.min(delay * 2, IDB_RETRY_MAX_MS);
        await new Promise(resolve => setTimeout(resolve, delay));
        saved = await save();
      }
    } finally {
      this.unsharedExitWrites -= 1;
    }
    return { saved, exitCheckpoint };
  }

  private async persistUpdate(update: Uint8Array, onCommitted: () => void, checkpoint?: string, onSaved?: () => void): Promise<void> {
    // A write can finish after leaving the room. Retry the captured bytes
    // once without reading the destroyed document or waiting for a new edit.
    const save = () => writeCollabRoomUpdate(this.roomId, update, onCommitted).catch(() => false);
    let saved = await save();
    if (!saved) {
      if (!this.destroyed) await new Promise(resolve => setTimeout(resolve, IDB_SAVE_DEBOUNCE_MS));
      saved = await save();
    }
    let exitCheckpoint: string | undefined;
    if (!saved && this.destroyed) {
      const retry = await this.persistDestroyedUpdate(update, save);
      saved = retry.saved;
      exitCheckpoint = retry.exitCheckpoint;
      if (!saved) return;
    }
    if (saved) {
      this.idbRetryDelayMs = IDB_SAVE_DEBOUNCE_MS;
      if (checkpoint) this.clearReloadCheckpoint(checkpoint);
      if (exitCheckpoint) this.clearReloadCheckpoint(exitCheckpoint);
      onSaved?.();
      return;
    }
    if (this.destroyed) return;
    if (onSaved) this.rememberRecoveryCallback(update, onSaved);
    this.idbUpdates.unshift(update);
    // An idle editor will not otherwise schedule another attempt. Back off
    // on persistent failures so disabled or full storage cannot spin.
    this.idbRetryDelayMs = Math.min(this.idbRetryDelayMs * 2, IDB_RETRY_MAX_MS);
    if (typeof indexedDB !== 'undefined') this.scheduleSave(this.idbRetryDelayMs);
  }

  private scheduleSave(delayMs = IDB_SAVE_DEBOUNCE_MS): void {
    if (this.idbSaveTimer) return;
    this.idbSaveTimer = setTimeout(() => {
      this.idbSaveTimer = null;
      if (!this.destroyed) this.flush();
    }, delayMs);
  }
}
