import { createStore } from 'zustand/vanilla';
import {
  addSoloLayers as addSoloLayersToState,
  clearAllSolo as clearAllSoloState,
  createEmptyLayerViewState,
  EMPTY_STRING_SET,
  type LayerViewState,
  toggleLockGroup as toggleLockGroupState,
  toggleLockLayer as toggleLockLayerState,
  toggleLockReferenceImage as toggleLockReferenceImageState,
  toggleSoloGroup as toggleSoloGroupState,
  toggleSoloLayer as toggleSoloLayerState,
  unlockAllLayers as unlockAllLayersState
} from '../lib/editor/layerViewState';
import type { SerializedLayerViewState } from '../types/role';
import type { GlobalHistoryController } from './historyStore';

export interface LayerViewActions {
  toggleSoloLayer(id: string): void;
  toggleSoloGroup(groupId: string): void;
  clearAllSolo(): void;
  toggleLockLayer(id: string): void;
  toggleLockGroup(groupId: string): void;
  toggleLockReferenceImage(imageId: string): void;
  unlockAllLayers(): void;
}

export interface LayerViewStateStore extends LayerViewActions {
  state: LayerViewState;
  actions: LayerViewActions;
  addSoloLayers(ids: readonly string[]): void;
  resetViewState(): void;
  replaceViewState(next?: SerializedLayerViewState): void;
  applyHistoryState(next: LayerViewState): void;
  suppressNextAutoSolo(): void;
  consumeResetFlag(): boolean;
}

export function createLayerViewStore(getHistory: () => GlobalHistoryController | undefined) {
  let suppressNextAutoSoloFlag = false;

  return createStore<LayerViewStateStore>((set, get) => {
    const commitTransition = (updater: (current: LayerViewState) => LayerViewState) => {
      const before = get().state;
      const after = updater(before);
      if (after === before) return;
      set({ state: after });
      getHistory()?.push({ domain: 'layer-view', before, after });
    };

    const setStateSilent = (updater: (current: LayerViewState) => LayerViewState) => {
      const before = get().state;
      const after = updater(before);
      if (after === before) return;
      set({ state: after });
    };

    const actions: LayerViewActions = {
      toggleSoloLayer: id => commitTransition(current => toggleSoloLayerState(current, id)),
      toggleSoloGroup: groupId => commitTransition(current => toggleSoloGroupState(current, groupId)),
      clearAllSolo: () => commitTransition(current => clearAllSoloState(current)),
      toggleLockLayer: id => commitTransition(current => toggleLockLayerState(current, id)),
      toggleLockGroup: groupId => commitTransition(current => toggleLockGroupState(current, groupId)),
      toggleLockReferenceImage: imageId => commitTransition(current => toggleLockReferenceImageState(current, imageId)),
      unlockAllLayers: () => commitTransition(current => unlockAllLayersState(current))
    };

    return {
      state: createEmptyLayerViewState(),
      actions,
      ...actions,
      addSoloLayers: ids => {
        if (!ids.length) return;
        setStateSilent(current => addSoloLayersToState(current, ids));
      },
      resetViewState: () => {
        suppressNextAutoSoloFlag = true;
        set({ state: createEmptyLayerViewState() });
      },
      replaceViewState: next => {
        suppressNextAutoSoloFlag = true;
        const nextState = next
          ? {
              soloLayerIds: next.soloLayerIds.length ? new Set(next.soloLayerIds) : EMPTY_STRING_SET,
              soloGroupIds: next.soloGroupIds.length ? new Set(next.soloGroupIds) : EMPTY_STRING_SET,
              lockedLayerIds: next.lockedLayerIds.length ? new Set(next.lockedLayerIds) : EMPTY_STRING_SET,
              lockedGroupIds: next.lockedGroupIds.length ? new Set(next.lockedGroupIds) : EMPTY_STRING_SET,
              lockedReferenceImageIds: EMPTY_STRING_SET
            }
          : createEmptyLayerViewState();
        set({ state: nextState });
      },
      applyHistoryState: next => {
        suppressNextAutoSoloFlag = true;
        set({ state: next });
      },
      suppressNextAutoSolo: () => {
        suppressNextAutoSoloFlag = true;
      },
      consumeResetFlag: () => {
        if (!suppressNextAutoSoloFlag) return false;
        suppressNextAutoSoloFlag = false;
        return true;
      }
    };
  });
}
