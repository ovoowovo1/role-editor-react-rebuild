import { useCallback, useMemo, useRef, useState } from 'react';
import {
  HISTORY_LIMIT,
  type GlobalHistoryEntry,
  type GlobalHistoryLeafEntry
} from '../lib/editor/editorHistoryTypes';
import type { CollabHistorySyncAction, CollabHistorySyncPayload } from '../types/collab';
import {
  clearGlobalHistory,
  clearGlobalRedo,
  collectLiveRoleCrdtTxIds,
  collectReachableReferenceImageUrls,
  createGlobalHistoryState,
  popGlobalUndo,
  pushGlobalHistoryEntry,
  shiftGlobalRedo,
  type GlobalHistoryResolver,
  type GlobalHistoryState,
  type LiveRoleCrdtTxIds
} from '../lib/editor/globalHistoryCore';

export type GlobalHistorySyncListener = (
  action: CollabHistorySyncAction,
  liveRoleCrdtTxIds?: CollabHistorySyncPayload
) => void;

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

export function useGlobalHistory(limit = HISTORY_LIMIT): GlobalHistoryController {
  const [state, setState] = useState<GlobalHistoryState>(createGlobalHistoryState);
  const stateRef = useRef<GlobalHistoryState>(state);
  const txDepthRef = useRef(0);
  const txBufferRef = useRef<GlobalHistoryLeafEntry[]>([]);
  const syncListenersRef = useRef<Set<GlobalHistorySyncListener>>(new Set());

  const emitSync = useCallback(
    (action: CollabHistorySyncAction, payload?: CollabHistorySyncPayload) => {
      for (const listener of syncListenersRef.current) {
        listener(action, payload);
      }
    },
    []
  );

  const commitState = useCallback((next: GlobalHistoryState) => {
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
  }, []);

  const commitPush = useCallback(
    (entry: GlobalHistoryEntry) => {
      const prev = stateRef.current;
      const hadFuture = prev.future.length > 0;
      const willTrim = prev.past.length + 1 > limit;
      const next = pushGlobalHistoryEntry(prev, entry, limit);
      commitState(next);
      if (hadFuture) {
        emitSync('clear-redo');
      }
      if (willTrim) {
        emitSync('reconcile', collectLiveRoleCrdtTxIds(next));
      }
    },
    [commitState, emitSync, limit]
  );

  const push = useCallback(
    (entry: GlobalHistoryEntry) => {
      if (txDepthRef.current > 0) {
        if (entry.domain === 'composite') {
          txBufferRef.current.push(...entry.entries);
        } else {
          txBufferRef.current.push(entry);
        }
        return;
      }
      commitPush(entry);
    },
    [commitPush]
  );

  const beginTransaction = useCallback(() => {
    txDepthRef.current += 1;
  }, []);

  const commitTransaction = useCallback(() => {
    if (txDepthRef.current <= 0) return;
    txDepthRef.current -= 1;
    if (txDepthRef.current > 0) return;
    const entries = txBufferRef.current;
    txBufferRef.current = [];
    if (entries.length === 0) return;
    if (entries.length === 1) {
      commitPush(entries[0]);
      return;
    }
    commitPush({ domain: 'composite', entries });
  }, [commitPush]);

  const abortTransaction = useCallback(() => {
    txDepthRef.current = 0;
    txBufferRef.current = [];
  }, []);

  const undo = useCallback(
    (resolveInverse: GlobalHistoryResolver) => {
      const result = popGlobalUndo(stateRef.current, resolveInverse, limit);
      if (result.state !== stateRef.current) {
        commitState(result.state);
      }
      if (result.skipped) {
        emitSync('reconcile', collectLiveRoleCrdtTxIds(result.state));
      }
      return result.applied;
    },
    [commitState, emitSync, limit]
  );

  const redo = useCallback(
    (resolveInverse: GlobalHistoryResolver) => {
      const result = shiftGlobalRedo(stateRef.current, resolveInverse, limit);
      if (result.state !== stateRef.current) {
        commitState(result.state);
      }
      if (result.skipped) {
        emitSync('reconcile', collectLiveRoleCrdtTxIds(result.state));
      }
      return result.applied;
    },
    [commitState, emitSync, limit]
  );

  const clear = useCallback(() => {
    txDepthRef.current = 0;
    txBufferRef.current = [];
    commitState(clearGlobalHistory(stateRef.current));
    emitSync('clear');
  }, [commitState, emitSync]);

  const clearRedo = useCallback(() => {
    commitState(clearGlobalRedo(stateRef.current));
    emitSync('clear-redo');
  }, [commitState, emitSync]);

  const collectUrls = useCallback(
    () => collectReachableReferenceImageUrls(stateRef.current),
    []
  );

  const collectTxIds = useCallback(
    () => collectLiveRoleCrdtTxIds(stateRef.current),
    []
  );

  const subscribeSync = useCallback((listener: GlobalHistorySyncListener) => {
    syncListenersRef.current.add(listener);
    return () => {
      syncListenersRef.current.delete(listener);
    };
  }, []);

  return useMemo(
    () => ({
      canUndo: state.past.length > 0,
      canRedo: state.future.length > 0,
      prunedGeneration: state.prunedGeneration,
      push,
      beginTransaction,
      commitTransaction,
      abortTransaction,
      undo,
      redo,
      clear,
      clearRedo,
      collectReachableReferenceImageUrls: collectUrls,
      collectLiveRoleCrdtTxIds: collectTxIds,
      subscribeSync
    }),
    [
      abortTransaction,
      beginTransaction,
      clear,
      clearRedo,
      collectTxIds,
      collectUrls,
      commitTransaction,
      push,
      redo,
      state.future.length,
      state.past.length,
      state.prunedGeneration,
      subscribeSync,
      undo
    ]
  );
}
