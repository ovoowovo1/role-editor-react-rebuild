import { HISTORY_LIMIT, type GlobalHistoryEntry } from './editorHistoryTypes';
import { cloneHistoryEntry } from './editorTransformUtils';

export interface GlobalHistoryState {
  past: GlobalHistoryEntry[];
  future: GlobalHistoryEntry[];
  prunedGeneration: number;
}

export interface GlobalHistoryStepResult {
  state: GlobalHistoryState;
  applied: boolean;
}

export function createGlobalHistoryState(): GlobalHistoryState {
  return {
    past: [],
    future: [],
    prunedGeneration: 0
  };
}

export function cloneGlobalHistoryEntry(entry: GlobalHistoryEntry): GlobalHistoryEntry {
  if (entry.domain === 'role') {
    return {
      domain: 'role',
      entry: cloneHistoryEntry(entry.entry)
    };
  }
  return entry;
}

export function pushGlobalHistoryEntry(
  state: GlobalHistoryState,
  entry: GlobalHistoryEntry,
  limit = HISTORY_LIMIT
): GlobalHistoryState {
  const cloned = cloneGlobalHistoryEntry(entry);
  const appended = [...state.past, cloned];
  const trimmed = appended.length > limit;
  const past = trimmed ? appended.slice(appended.length - limit) : appended;
  const discardedFuture = state.future.length > 0;
  return {
    past,
    future: [],
    prunedGeneration: trimmed || discardedFuture ? state.prunedGeneration + 1 : state.prunedGeneration
  };
}

export function popGlobalUndo(
  state: GlobalHistoryState,
  resolveInverse: (entry: GlobalHistoryEntry) => GlobalHistoryEntry | null,
  limit = HISTORY_LIMIT
): GlobalHistoryStepResult {
  if (!state.past.length) return { state, applied: false };
  const entry = state.past[state.past.length - 1];
  const inverse = resolveInverse(entry);
  if (!inverse) return { state, applied: false };
  const nextFuture = [cloneGlobalHistoryEntry(inverse), ...state.future];
  const trimmed = nextFuture.length > limit;
  return {
    applied: true,
    state: {
      past: state.past.slice(0, -1),
      future: trimmed ? nextFuture.slice(0, limit) : nextFuture,
      prunedGeneration: trimmed ? state.prunedGeneration + 1 : state.prunedGeneration
    }
  };
}

export function shiftGlobalRedo(
  state: GlobalHistoryState,
  resolveInverse: (entry: GlobalHistoryEntry) => GlobalHistoryEntry | null,
  limit = HISTORY_LIMIT
): GlobalHistoryStepResult {
  if (!state.future.length) return { state, applied: false };
  const entry = state.future[0];
  const inverse = resolveInverse(entry);
  if (!inverse) return { state, applied: false };
  const nextPast = [...state.past, cloneGlobalHistoryEntry(inverse)];
  const trimmed = nextPast.length > limit;
  return {
    applied: true,
    state: {
      past: trimmed ? nextPast.slice(nextPast.length - limit) : nextPast,
      future: state.future.slice(1),
      prunedGeneration: trimmed ? state.prunedGeneration + 1 : state.prunedGeneration
    }
  };
}

export function clearGlobalHistory(state: GlobalHistoryState): GlobalHistoryState {
  if (!state.past.length && !state.future.length) return state;
  return {
    past: [],
    future: [],
    prunedGeneration: state.prunedGeneration + 1
  };
}

export function clearGlobalRedo(state: GlobalHistoryState): GlobalHistoryState {
  if (!state.future.length) return state;
  return {
    past: state.past,
    future: [],
    prunedGeneration: state.prunedGeneration + 1
  };
}

export function collectReachableReferenceImageUrls(state: GlobalHistoryState): Set<string> {
  const urls = new Set<string>();
  for (const stack of [state.past, state.future]) {
    for (const entry of stack) {
      if (entry.domain !== 'reference-image') continue;
      for (const image of entry.before.images) urls.add(image.src);
      for (const image of entry.after.images) urls.add(image.src);
    }
  }
  return urls;
}
