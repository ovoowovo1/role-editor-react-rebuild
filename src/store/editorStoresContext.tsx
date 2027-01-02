import { createContext, type ReactNode, useContext } from 'react';
import { useStore } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { ShellUiStoreState } from './shellUiStore';

const ShellUiStoreContext = createContext<StoreApi<ShellUiStoreState> | null>(null);
const FALLBACK_EMPTY_STORE = createStore<null>(() => null);

export function EditorStoresProvider({ shellUiStore, children }: { shellUiStore: StoreApi<ShellUiStoreState>; children: ReactNode }) {
  return <ShellUiStoreContext.Provider value={shellUiStore}>{children}</ShellUiStoreContext.Provider>;
}

export function useOptionalShellUiStoreApi(): StoreApi<ShellUiStoreState> | null {
  return useContext(ShellUiStoreContext);
}

export function useShellUiStoreApi(): StoreApi<ShellUiStoreState> {
  const store = useOptionalShellUiStoreApi();
  if (!store) {
    throw new Error('useShellUiStoreApi must be used within an EditorStoresProvider');
  }
  return store;
}

export function useShellUiSelector<T>(selector: (state: ShellUiStoreState) => T): T {
  const store = useShellUiStoreApi();
  return useStore(store, selector);
}

export function useOptionalShellUiState(): ShellUiStoreState | null {
  const store = useOptionalShellUiStoreApi();
  return useStore((store ?? FALLBACK_EMPTY_STORE) as StoreApi<ShellUiStoreState | null>);
}
