import { useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { StoreApi } from 'zustand/vanilla';
import type { TopBarMode } from '../../constants/tabs';
import { type GlobalHistoryController, useOptionalGlobalHistory } from '../../hooks/useGlobalHistory';
import { createShellUiStore, type ShellUiStoreState } from '../../store/shellUiStore';
import type { PartTab } from '../../types/role';

export function useShellUiStore(
  initialTopBarMode: TopBarMode,
  onPartTabChange: (tab: PartTab) => void,
  history?: GlobalHistoryController
): StoreApi<ShellUiStoreState> {
  const globalHistory = useOptionalGlobalHistory(history);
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
  return store;
}

export function useEditorShellUiState(initialTopBarMode: TopBarMode, onPartTabChange: (tab: PartTab) => void, history?: GlobalHistoryController) {
  const store = useShellUiStore(initialTopBarMode, onPartTabChange, history);
  return useStore(store);
}
