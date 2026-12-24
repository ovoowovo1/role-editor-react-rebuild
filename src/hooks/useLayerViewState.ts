import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReferenceImageLayer } from '../types/referenceImage';
import type { RoleDocument } from '../types/role';
import {
  addSoloLayers as addSoloLayersToState,
  clearAllSolo as clearAllSoloState,
  createEmptyLayerViewState,
  resolveLayerViewState,
  toggleLockGroup as toggleLockGroupState,
  toggleLockLayer as toggleLockLayerState,
  toggleLockReferenceImage as toggleLockReferenceImageState,
  toggleSoloGroup as toggleSoloGroupState,
  toggleSoloLayer as toggleSoloLayerState,
  unlockAllLayers as unlockAllLayersState,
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
  consumeResetFlag(): boolean;
}

export function useLayerViewStateStore(): LayerViewStateStore {
  const [state, setState] = useState<LayerViewState>(createEmptyLayerViewState);
  const suppressNextAutoSoloRef = useRef(false);

  const toggleSoloLayer = useCallback((id: string) => {
    setState((current) => toggleSoloLayerState(current, id));
  }, []);

  const toggleSoloGroup = useCallback((groupId: string) => {
    setState((current) => toggleSoloGroupState(current, groupId));
  }, []);

  const addSoloLayers = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    setState((current) => addSoloLayersToState(current, ids));
  }, []);

  const clearAllSolo = useCallback(() => {
    setState((current) => clearAllSoloState(current));
  }, []);

  const toggleLockLayer = useCallback((id: string) => {
    setState((current) => toggleLockLayerState(current, id));
  }, []);

  const toggleLockGroup = useCallback((groupId: string) => {
    setState((current) => toggleLockGroupState(current, groupId));
  }, []);

  const toggleLockReferenceImage = useCallback((imageId: string) => {
    setState((current) => toggleLockReferenceImageState(current, imageId));
  }, []);

  const unlockAllLayers = useCallback(() => {
    setState((current) => unlockAllLayersState(current));
  }, []);

  const resetViewState = useCallback(() => {
    suppressNextAutoSoloRef.current = true;
    setState(createEmptyLayerViewState());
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
      consumeResetFlag
    }),
    [
      addSoloLayers,
      clearAllSolo,
      consumeResetFlag,
      resetViewState,
      state,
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
  previousDecoIds: ReadonlySet<string>,
  currentDecoIds: ReadonlySet<string>,
  wasSoloActive: boolean,
  resolved: ResolvedLayerViewState
): string[] {
  if (!wasSoloActive || !resolved.isSoloActive) return [];
  const addedIds: string[] = [];
  for (const id of currentDecoIds) {
    if (!previousDecoIds.has(id) && !resolved.effectiveSoloLayerIds.has(id)) {
      addedIds.push(id);
    }
  }
  return addedIds;
}

export function useResolvedLayerViewState(
  role: RoleDocument,
  referenceImages: readonly Pick<ReferenceImageLayer, 'id'>[],
  store: LayerViewStateStore
): ResolvedLayerViewState {
  const resolved = useMemo(
    () => resolveLayerViewState(role, store.state, referenceImages),
    [referenceImages, role, store.state]
  );

  const previousDecoIdsRef = useRef<Set<string>>(new Set(role.decorations.map((deco) => deco.id)));
  const wasSoloActiveRef = useRef(resolved.isSoloActive);

  useEffect(() => {
    const currentDecoIds = new Set(role.decorations.map((deco) => deco.id));
    if (store.consumeResetFlag()) {
      previousDecoIdsRef.current = currentDecoIds;
      wasSoloActiveRef.current = resolved.isSoloActive;
      return;
    }

    const addedIds = findAutoSoloAddedLayerIds(
      previousDecoIdsRef.current,
      currentDecoIds,
      wasSoloActiveRef.current,
      resolved
    );
    if (addedIds.length > 0) {
      store.addSoloLayers(addedIds);
    }

    previousDecoIdsRef.current = currentDecoIds;
    wasSoloActiveRef.current = resolved.isSoloActive;
  }, [resolved, role.decorations, store]);

  return resolved;
}
