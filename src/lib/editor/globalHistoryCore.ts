import {
  HISTORY_LIMIT,
  type GlobalHistoryEntry,
  type GlobalHistoryLeafEntry
} from './editorHistoryTypes';
import { cloneHistoryEntry } from './editorTransformUtils';

export interface GlobalHistoryState {
  past: GlobalHistoryEntry[];
  future: GlobalHistoryEntry[];
  prunedGeneration: number;
}

export type GlobalHistoryResolveResult =
  | { status: 'applied'; inverse: GlobalHistoryEntry }
  | { status: 'skip' }
  | { status: 'abort' };

export type GlobalHistoryResolver = (
  entry: GlobalHistoryEntry
) => GlobalHistoryResolveResult | GlobalHistoryEntry | null;

export interface GlobalHistoryStepResult {
  state: GlobalHistoryState;
  applied: boolean;
  skipped: boolean;
}

export function createGlobalHistoryState(): GlobalHistoryState {
  return {
    past: [],
    future: [],
    prunedGeneration: 0
  };
}

function cloneGlobalHistoryLeaf(entry: GlobalHistoryLeafEntry): GlobalHistoryLeafEntry {
  if (entry.domain === 'role') {
    return {
      domain: 'role',
      entry: cloneHistoryEntry(entry.entry)
    };
  }
  return entry;
}

export function cloneGlobalHistoryEntry(entry: GlobalHistoryEntry): GlobalHistoryEntry {
  if (entry.domain === 'composite') {
    return {
      domain: 'composite',
      entries: entry.entries.map(cloneGlobalHistoryLeaf)
    };
  }
  return cloneGlobalHistoryLeaf(entry);
}

function normalizeResolveResult(
  raw: GlobalHistoryResolveResult | GlobalHistoryEntry | null
): GlobalHistoryResolveResult {
  if (raw === null) return { status: 'abort' };
  if ('status' in raw) return raw;
  return { status: 'applied', inverse: raw };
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
  resolveInverse: GlobalHistoryResolver,
  limit = HISTORY_LIMIT
): GlobalHistoryStepResult {
  let past = state.past;
  let prunedGeneration = state.prunedGeneration;
  let skipped = false;

  while (past.length > 0) {
    const entry = past[past.length - 1];
    const resolved = normalizeResolveResult(resolveInverse(entry));
    if (resolved.status === 'skip') {
      past = past.slice(0, -1);
      prunedGeneration += 1;
      skipped = true;
      continue;
    }
    if (resolved.status === 'abort') {
      return {
        applied: false,
        skipped,
        state: skipped ? { past, future: state.future, prunedGeneration } : state
      };
    }
    const nextFuture = [cloneGlobalHistoryEntry(resolved.inverse), ...state.future];
    const trimmed = nextFuture.length > limit;
    return {
      applied: true,
      skipped,
      state: {
        past: past.slice(0, -1),
        future: trimmed ? nextFuture.slice(0, limit) : nextFuture,
        prunedGeneration: trimmed ? prunedGeneration + 1 : prunedGeneration
      }
    };
  }

  return {
    applied: false,
    skipped,
    state: skipped ? { past, future: state.future, prunedGeneration } : state
  };
}

export function shiftGlobalRedo(
  state: GlobalHistoryState,
  resolveInverse: GlobalHistoryResolver,
  limit = HISTORY_LIMIT
): GlobalHistoryStepResult {
  let future = state.future;
  let prunedGeneration = state.prunedGeneration;
  let skipped = false;

  while (future.length > 0) {
    const entry = future[0];
    const resolved = normalizeResolveResult(resolveInverse(entry));
    if (resolved.status === 'skip') {
      future = future.slice(1);
      prunedGeneration += 1;
      skipped = true;
      continue;
    }
    if (resolved.status === 'abort') {
      return {
        applied: false,
        skipped,
        state: skipped ? { past: state.past, future, prunedGeneration } : state
      };
    }
    const nextPast = [...state.past, cloneGlobalHistoryEntry(resolved.inverse)];
    const trimmed = nextPast.length > limit;
    return {
      applied: true,
      skipped,
      state: {
        past: trimmed ? nextPast.slice(nextPast.length - limit) : nextPast,
        future: future.slice(1),
        prunedGeneration: trimmed ? prunedGeneration + 1 : prunedGeneration
      }
    };
  }

  return {
    applied: false,
    skipped,
    state: skipped ? { past: state.past, future, prunedGeneration } : state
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

function collectLeafReferenceImageUrls(entry: GlobalHistoryLeafEntry, urls: Set<string>): void {
  if (entry.domain !== 'reference-image') return;
  for (const image of entry.before.images) urls.add(image.src);
  for (const image of entry.after.images) urls.add(image.src);
}

export function collectReachableReferenceImageUrls(state: GlobalHistoryState): Set<string> {
  const urls = new Set<string>();
  for (const stack of [state.past, state.future]) {
    for (const entry of stack) {
      if (entry.domain === 'composite') {
        for (const leaf of entry.entries) collectLeafReferenceImageUrls(leaf, urls);
      } else {
        collectLeafReferenceImageUrls(entry, urls);
      }
    }
  }
  return urls;
}

export interface LiveRoleCrdtTxIds {
  past: Set<string>;
  future: Set<string>;
}

function collectLeafCrdtTxIds(entry: GlobalHistoryLeafEntry, txIds: Set<string>): void {
  if (entry.domain === 'role-crdt' && entry.txId) {
    txIds.add(entry.txId);
  }
}

function collectStackCrdtTxIds(entries: readonly GlobalHistoryEntry[]): Set<string> {
  const txIds = new Set<string>();
  for (const entry of entries) {
    if (entry.domain === 'composite') {
      for (const leaf of entry.entries) collectLeafCrdtTxIds(leaf, txIds);
    } else {
      collectLeafCrdtTxIds(entry, txIds);
    }
  }
  return txIds;
}

export function collectLiveRoleCrdtTxIds(state: GlobalHistoryState): LiveRoleCrdtTxIds {
  return {
    past: collectStackCrdtTxIds(state.past),
    future: collectStackCrdtTxIds(state.future)
  };
}
