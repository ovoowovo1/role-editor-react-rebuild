import { useCallback, useMemo, useRef, useState } from 'react';
import { HISTORY_LIMIT, type GlobalHistoryEntry } from '../lib/editor/editorHistoryTypes';
import {
  clearGlobalHistory,
  clearGlobalRedo,
  collectReachableReferenceImageUrls,
  createGlobalHistoryState,
  popGlobalUndo,
  pushGlobalHistoryEntry,
  shiftGlobalRedo,
  type GlobalHistoryState
} from '../lib/editor/globalHistoryCore';

export interface GlobalHistoryController {
  canUndo: boolean;
  canRedo: boolean;
  prunedGeneration: number;
  push(entry: GlobalHistoryEntry): void;
  undo(resolveInverse: (entry: GlobalHistoryEntry) => GlobalHistoryEntry | null): boolean;
  redo(resolveInverse: (entry: GlobalHistoryEntry) => GlobalHistoryEntry | null): boolean;
  clear(): void;
  clearRedo(): void;
  collectReachableReferenceImageUrls(): Set<string>;
}

export function useGlobalHistory(limit = HISTORY_LIMIT): GlobalHistoryController {
  const [state, setState] = useState<GlobalHistoryState>(createGlobalHistoryState);
  const stateRef = useRef<GlobalHistoryState>(state);

  const commitState = useCallback((next: GlobalHistoryState) => {
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
  }, []);

  const push = useCallback(
    (entry: GlobalHistoryEntry) => {
      commitState(pushGlobalHistoryEntry(stateRef.current, entry, limit));
    },
    [commitState, limit]
  );

  const undo = useCallback(
    (resolveInverse: (entry: GlobalHistoryEntry) => GlobalHistoryEntry | null) => {
      const result = popGlobalUndo(stateRef.current, resolveInverse, limit);
      if (!result.applied) return false;
      commitState(result.state);
      return true;
    },
    [commitState, limit]
  );

  const redo = useCallback(
    (resolveInverse: (entry: GlobalHistoryEntry) => GlobalHistoryEntry | null) => {
      const result = shiftGlobalRedo(stateRef.current, resolveInverse, limit);
      if (!result.applied) return false;
      commitState(result.state);
      return true;
    },
    [commitState, limit]
  );

  const clear = useCallback(() => {
    commitState(clearGlobalHistory(stateRef.current));
  }, [commitState]);

  const clearRedo = useCallback(() => {
    commitState(clearGlobalRedo(stateRef.current));
  }, [commitState]);

  const collectUrls = useCallback(
    () => collectReachableReferenceImageUrls(stateRef.current),
    []
  );

  return useMemo(
    () => ({
      canUndo: state.past.length > 0,
      canRedo: state.future.length > 0,
      prunedGeneration: state.prunedGeneration,
      push,
      undo,
      redo,
      clear,
      clearRedo,
      collectReachableReferenceImageUrls: collectUrls
    }),
    [clear, clearRedo, collectUrls, push, redo, state.future.length, state.past.length, state.prunedGeneration, undo]
  );
}
