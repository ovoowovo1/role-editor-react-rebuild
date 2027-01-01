import { reportCollabError } from './collabTelemetry';
import * as Y from 'yjs';
import { base64ToBytes } from './collabFrameProtocol';

const PREFIX = 'tw-collab-closing:';
export const CLOSING_CHECKPOINT_MAX_BYTES = 64 * 1024;
const MAX_RECORD_LENGTH = 4 * Math.ceil(CLOSING_CHECKPOINT_MAX_BYTES / 3);
const MAX_TOTAL_LENGTH = 256 * 1024;
const roomPrefix = (roomId: string) => PREFIX + roomId + ':';

export type ClosingCheckpointReceipt = {
  key: string;
  encoded: string;
};

type ClosingCheckpoint = ClosingCheckpointReceipt & { update: Uint8Array };

// Validate each record before combining it so one corrupt backup cannot
// prevent recovery of independent edits from the other storage backend.
export function decodeStoredCheckpoint(encoded: string): Uint8Array | null {
  try {
    const update = base64ToBytes(encoded);
    Y.decodeUpdate(update);
    return update;
  } catch (error) {

    reportCollabError('closingCheckpoint#1', error);
    return null;
  }
}

// One key per checkpoint avoids one tab overwriting a different tab's edits.
export function saveClosingCheckpoint(roomId: string, encoded: string): ClosingCheckpointReceipt | undefined {
  if (encoded.length > MAX_RECORD_LENGTH) return;
  try {
    const prefix = roomPrefix(roomId);
    let size = encoded.length;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const prior = localStorage.getItem(key) ?? '';
      if (key.startsWith(prefix) && prior === encoded) return { key, encoded };
      size += prior.length;
      if (size > MAX_TOTAL_LENGTH) return;
    }
    const key = prefix + crypto.randomUUID();
    localStorage.setItem(key, encoded);
    return { key, encoded };
  } catch (error) {

    reportCollabError('closingCheckpoint#2', error);
    // The same-tab checkpoint and normal IndexedDB save remain available.
  }
}

export function readClosingCheckpoints(roomId: string): ClosingCheckpoint[] {
  const records: ClosingCheckpoint[] = [];
  const corruptKeys: string[] = [];
  try {
    const prefix = roomPrefix(roomId);
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const encoded = localStorage.getItem(key);
      if (!encoded || encoded.length > MAX_RECORD_LENGTH) {
        corruptKeys.push(key);
        continue;
      }
      const update = decodeStoredCheckpoint(encoded);
      if (update) records.push({ key, encoded, update });
      else corruptKeys.push(key);
    }
    for (const key of corruptKeys) localStorage.removeItem(key);
  } catch (error) {

    reportCollabError('closingCheckpoint#3', error);
    // Local storage can be disabled independently of IndexedDB.
  }
  return records;
}

export function clearClosingCheckpoints(records: readonly ClosingCheckpointReceipt[]): void {
  try {
    for (const { key, encoded } of records) {
      if (localStorage.getItem(key) === encoded) localStorage.removeItem(key);
    }
  } catch (error) {

    reportCollabError('closingCheckpoint#4', error);
    // Reapplying an already saved Yjs update is idempotent.
  }
}
