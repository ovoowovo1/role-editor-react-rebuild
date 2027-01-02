import { useState } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { HISTORY_LIMIT } from '../lib/editor/editorHistoryTypes';
import { createGlobalHistoryStore, type GlobalHistoryController, type GlobalHistorySyncListener } from '../store/historyStore';

export type { GlobalHistoryController, GlobalHistorySyncListener };

const NOOP_STORE = createStore<null>(() => null);

export function useGlobalHistory(limit = HISTORY_LIMIT): GlobalHistoryController {
  const [store] = useState(() => createGlobalHistoryStore(limit));
  return useStore(store);
}

export function useOptionalGlobalHistory(external?: GlobalHistoryController, limit = HISTORY_LIMIT): GlobalHistoryController {
  const [fallbackStore] = useState(() => (external ? null : createGlobalHistoryStore(limit)));
  const fallbackState = useStore(fallbackStore ?? NOOP_STORE);
  return external ?? (fallbackState as GlobalHistoryController);
}
