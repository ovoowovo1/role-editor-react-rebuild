import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GlobalHistoryController } from './useGlobalHistory';
import type { ReferenceImageLayer } from '../types/referenceImage';
import type { RoleDocument, SerializedLayerViewState } from '../types/role';
import { layerIndex } from '../lib/editor/decorationEdits';
import {
  addSoloLayers as addSoloLayersToState,
  clearAllSolo as clearAllSoloState,
  createEmptyLayerViewState,
  EMPTY_STRING_SET,
  resolveLayerViewState,
  toggleLockGroup as toggleLockGroupState,
  toggleLockLayer as toggleLockLayerState,
  toggleLockReferenceImage as toggleLockReferenceImageState,
  toggleSoloGroup as toggleSoloGroupState,
  toggleSoloLayer as toggleSoloLayerState,
  unlockAllLayers as unlockAllLayersState,
  type EffectiveLockResolution,
  type LayerViewState,
  type ResolvedLayerViewState
} from '../lib/editor/layerViewState';

export interface LayerViewStateStore {
  state: LayerViewState;
  toggleSoloLayer(id: string): void;
  toggleSoloGroup(groupId: string): void;
  addSoloLayers(ids: readonly string[]): void;
  clearAllSolo(): void;
  toggleLockLayer(id: string): void;
  toggleLockGroup(groupId: string): void;
  toggleLockReferenceImage(imageId: string): void;
  unlockAllLayers(): void;
  resetViewState(): void;
  replaceViewState(next?: SerializedLayerViewState): void;
  applyHistoryState(next: LayerViewState): void;
  suppressNextAutoSolo(): void;
  consumeResetFlag(): boolean;
}

export function useLayerViewStateStore(history?: GlobalHistoryController): LayerViewStateStore {
  const [state, setState] = useState<LayerViewState>(createEmptyLayerViewState);
  const stateRef = useRef<LayerViewState>(state);
  const suppressNextAutoSoloRef = useRef(false);

  const commitTransition = useCallback(
    (updater: (current: LayerViewState) => LayerViewState) => {
      const before = stateRef.current;
      const after = updater(before);
      if (after === before) return;
      stateRef.current = after;
      setState(after);
      history?.push({ domain: 'layer-view', before, after });
    },
    [history]
  );

  const setStateSilent = useCallback((updater: (current: LayerViewState) => LayerViewState) => {
    const before = stateRef.current;
    const after = updater(before);
    if (after === before) return;
    stateRef.current = after;
    setState(after);
  }, []);

  const toggleSoloLayer = useCallback(
    (id: string) => {
      commitTransition(current => toggleSoloLayerState(current, id));
    },
    [commitTransition]
  );

  const toggleSoloGroup = useCallback(
    (groupId: string) => {
      commitTransition(current => toggleSoloGroupState(current, groupId));
    },
    [commitTransition]
  );

  const addSoloLayers = useCallback(
    (ids: readonly string[]) => {
      if (!ids.length) return;
      setStateSilent(current => addSoloLayersToState(current, ids));
    },
    [setStateSilent]
  );

  const clearAllSolo = useCallback(() => {
    commitTransition(current => clearAllSoloState(current));
  }, [commitTransition]);

  const toggleLockLayer = useCallback(
    (id: string) => {
      commitTransition(current => toggleLockLayerState(current, id));
    },
    [commitTransition]
  );

  const toggleLockGroup = useCallback(
    (groupId: string) => {
      commitTransition(current => toggleLockGroupState(current, groupId));
    },
    [commitTransition]
  );

  const toggleLockReferenceImage = useCallback(
    (imageId: string) => {
      commitTransition(current => toggleLockReferenceImageState(current, imageId));
    },
    [commitTransition]
  );

  const unlockAllLayers = useCallback(() => {
    commitTransition(current => unlockAllLayersState(current));
  }, [commitTransition]);

  const resetViewState = useCallback(() => {
    suppressNextAutoSoloRef.current = true;
    const next = createEmptyLayerViewState();
    stateRef.current = next;
    setState(next);
  }, []);

  const replaceViewState = useCallback((next?: SerializedLayerViewState) => {
    suppressNextAutoSoloRef.current = true;
    const nextState = next
      ? {
          soloLayerIds: next.soloLayerIds.length ? new Set(next.soloLayerIds) : EMPTY_STRING_SET,
          soloGroupIds: next.soloGroupIds.length ? new Set(next.soloGroupIds) : EMPTY_STRING_SET,
          lockedLayerIds: next.lockedLayerIds.length ? new Set(next.lockedLayerIds) : EMPTY_STRING_SET,
          lockedGroupIds: next.lockedGroupIds.length ? new Set(next.lockedGroupIds) : EMPTY_STRING_SET,
          lockedReferenceImageIds: EMPTY_STRING_SET
        }
      : createEmptyLayerViewState();
    stateRef.current = nextState;
    setState(nextState);
  }, []);

  const applyHistoryState = useCallback((next: LayerViewState) => {
    suppressNextAutoSoloRef.current = true;
    stateRef.current = next;
    setState(next);
  }, []);

  const suppressNextAutoSolo = useCallback(() => {
    suppressNextAutoSoloRef.current = true;
  }, []);

  const consumeResetFlag = useCallback(() => {
    if (!suppressNextAutoSoloRef.current) return false;
    suppressNextAutoSoloRef.current = false;
    return true;
  }, []);

  return useMemo(
    () => ({
      state,
      toggleSoloLayer,
      toggleSoloGroup,
      addSoloLayers,
      clearAllSolo,
      toggleLockLayer,
      toggleLockGroup,
      toggleLockReferenceImage,
      unlockAllLayers,
      resetViewState,
      replaceViewState,
      applyHistoryState,
      suppressNextAutoSolo,
      consumeResetFlag
    }),
    [
      addSoloLayers,
      applyHistoryState,
      clearAllSolo,
      consumeResetFlag,
      replaceViewState,
      resetViewState,
      state,
      suppressNextAutoSolo,
      toggleLockGroup,
      toggleLockLayer,
      toggleLockReferenceImage,
      toggleSoloGroup,
      toggleSoloLayer,
      unlockAllLayers
    ]
  );
}

export function findAutoSoloAddedLayerIds(
  previousDecoIds: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  currentDecoIds: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  wasSoloActive: boolean,
  resolved: ResolvedLayerViewState
): string[] {
  if (!wasSoloActive || !resolved.isSoloActive) return [];
  const addedIds: string[] = [];
  for (const id of currentDecoIds.keys()) {
    if (!previousDecoIds.has(id) && !resolved.effectiveSoloLayerIds.has(id)) {
      addedIds.push(id);
    }
  }
  return addedIds;
}

export function useResolvedLayerViewState(
  role: RoleDocument,
  referenceImages: readonly Pick<ReferenceImageLayer, 'id'>[],
  store: LayerViewStateStore,
  precomputedLocks?: EffectiveLockResolution
): ResolvedLayerViewState {
  // layerIndex(role.decorations) preserves referential identity across point/transform edits,
  // avoiding redundant O(N) scans during 60fps drag or slider interactions on 3000+ layers.
  const decoIndex = layerIndex(role.decorations);
  const resolved = useMemo(
    () => resolveLayerViewState(role, store.state, referenceImages, precomputedLocks),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- decoIndex + groups capture structural membership
    [decoIndex, precomputedLocks, referenceImages, role.groups, store.state]
  );

  const previousDecoIndexRef = useRef<ReadonlyMap<string, number>>(decoIndex);
  const wasSoloActiveRef = useRef(resolved.isSoloActive);

  useEffect(() => {
    const prevIndex = previousDecoIndexRef.current;
    const wasSoloActive = wasSoloActiveRef.current;
    previousDecoIndexRef.current = decoIndex;
    wasSoloActiveRef.current = resolved.isSoloActive;

    if (store.consumeResetFlag()) return;
    if (!wasSoloActive || !resolved.isSoloActive || prevIndex === decoIndex) return;

    const addedIds = findAutoSoloAddedLayerIds(prevIndex, decoIndex, wasSoloActive, resolved);
    if (addedIds.length > 0) {
      store.addSoloLayers(addedIds);
    }
  }, [decoIndex, resolved, store]);

  return resolved;
}
