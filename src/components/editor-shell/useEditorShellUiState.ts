import { useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { TopBarMode } from '../../constants/tabs';
import { type GlobalHistoryController, useGlobalHistory } from '../../hooks/useGlobalHistory';
import { createShellUiStore } from '../../store/shellUiStore';
import type { PartTab } from '../../types/role';

export function useEditorShellUiState(initialTopBarMode: TopBarMode, onPartTabChange: (tab: PartTab) => void, history?: GlobalHistoryController) {
  const fallbackHistory = useGlobalHistory();
  const globalHistory = history ?? fallbackHistory;
  const onPartTabChangeRef = useRef(onPartTabChange);
  onPartTabChangeRef.current = onPartTabChange;
  const historyRef = useRef(globalHistory);
  historyRef.current = globalHistory;

  const [store] = useState(() =>
    createShellUiStore(
      initialTopBarMode,
      () => onPartTabChangeRef.current,
      () => historyRef.current
    )
  );
  return useStore(store);
}
