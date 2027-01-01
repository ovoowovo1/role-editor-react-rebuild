import { createStore } from 'zustand/vanilla';
import { type GlobalHistoryEntry, type GlobalHistoryLeafEntry, HISTORY_LIMIT } from '../lib/editor/editorHistoryTypes';
import {
  clearGlobalHistory,
  clearGlobalRedo,
  collectLiveRoleCrdtTxIds,
  collectReachableReferenceImageUrls,
  createGlobalHistoryState,
  type GlobalHistoryResolver,
  type GlobalHistoryState,
  type LiveRoleCrdtTxIds,
  popGlobalUndo,
  pushGlobalHistoryEntry,
  shiftGlobalRedo
} from '../lib/editor/globalHistoryCore';
import type { CollabHistorySyncAction, CollabHistorySyncPayload } from '../types/collab';

export type GlobalHistorySyncListener = (action: CollabHistorySyncAction, liveRoleCrdtTxIds?: CollabHistorySyncPayload) => void;

export interface GlobalHistoryController {
  canUndo: boolean;
  canRedo: boolean;
  prunedGeneration: number;
  push(entry: GlobalHistoryEntry): void;
  beginTransaction(): void;
  commitTransaction(): void;
  abortTransaction(): void;
  undo(resolveInverse: GlobalHistoryResolver): boolean;
  redo(resolveInverse: GlobalHistoryResolver): boolean;
  clear(): void;
  clearRedo(): void;
  collectReachableReferenceImageUrls(): Set<string>;
  collectLiveRoleCrdtTxIds(): LiveRoleCrdtTxIds;
  subscribeSync(listener: GlobalHistorySyncListener): () => void;
}

export function createGlobalHistoryStore(limit = HISTORY_LIMIT) {
  let state: GlobalHistoryState = createGlobalHistoryState();
  let txDepth = 0;
  let txBuffer: GlobalHistoryLeafEntry[] = [];
  const syncListeners = new Set<GlobalHistorySyncListener>();

  const emitSync = (action: CollabHistorySyncAction, payload?: CollabHistorySyncPayload) => {
    for (const listener of syncListeners) {
      listener(action, payload);
    }
  };

  return createStore<GlobalHistoryController>(set => {
    const commitState = (next: GlobalHistoryState) => {
      if (next === state) return;
      state = next;
      set({
        canUndo: next.past.length > 0,
        canRedo: next.future.length > 0,
        prunedGeneration: next.prunedGeneration
      });
    };

    const commitPush = (entry: GlobalHistoryEntry) => {
      const prev = state;
      const hadFuture = prev.future.length > 0;
      const willTrim = prev.past.length + 1 > limit;
      const next = pushGlobalHistoryEntry(prev, entry, limit);
      commitState(next);
      if (hadFuture) emitSync('clear-redo');
      if (willTrim) emitSync('reconcile', collectLiveRoleCrdtTxIds(next));
    };

    return {
      canUndo: false,
      canRedo: false,
      prunedGeneration: 0,
      push(entry) {
        if (txDepth > 0) {
          if (entry.domain === 'composite') txBuffer.push(...entry.entries);
          else txBuffer.push(entry);
          return;
        }
        commitPush(entry);
      },
      beginTransaction() {
        txDepth += 1;
      },
      commitTransaction() {
        if (txDepth <= 0) return;
        txDepth -= 1;
        if (txDepth > 0) return;
        const entries = txBuffer;
        txBuffer = [];
        if (entries.length === 0) return;
        if (entries.length === 1) {
          commitPush(entries[0]);
          return;
        }
        commitPush({ domain: 'composite', entries });
      },
      abortTransaction() {
        txDepth = 0;
        txBuffer = [];
      },
      undo(resolveInverse) {
        const result = popGlobalUndo(state, resolveInverse, limit);
        if (result.state !== state) commitState(result.state);
        if (result.skipped) emitSync('reconcile', collectLiveRoleCrdtTxIds(result.state));
        return result.applied;
      },
      redo(resolveInverse) {
        const result = shiftGlobalRedo(state, resolveInverse, limit);
        if (result.state !== state) commitState(result.state);
        if (result.skipped) emitSync('reconcile', collectLiveRoleCrdtTxIds(result.state));
        return result.applied;
      },
      clear() {
        txDepth = 0;
        txBuffer = [];
        commitState(clearGlobalHistory(state));
        emitSync('clear');
      },
      clearRedo() {
        commitState(clearGlobalRedo(state));
        emitSync('clear-redo');
      },
      collectReachableReferenceImageUrls() {
        return collectReachableReferenceImageUrls(state);
      },
      collectLiveRoleCrdtTxIds() {
        return collectLiveRoleCrdtTxIds(state);
      },
      subscribeSync(listener) {
        syncListeners.add(listener);
        return () => {
          syncListeners.delete(listener);
        };
      }
    };
  });
}
