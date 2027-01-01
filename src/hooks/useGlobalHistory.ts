import { useState } from 'react';
import { useStore } from 'zustand';
import { HISTORY_LIMIT } from '../lib/editor/editorHistoryTypes';
import { createGlobalHistoryStore, type GlobalHistoryController, type GlobalHistorySyncListener } from '../store/historyStore';

export type { GlobalHistoryController, GlobalHistorySyncListener };

export function useGlobalHistory(limit = HISTORY_LIMIT): GlobalHistoryController {
  const [store] = useState(() => createGlobalHistoryStore(limit));
  return useStore(store);
}
