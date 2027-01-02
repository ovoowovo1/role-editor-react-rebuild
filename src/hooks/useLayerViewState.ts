import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { layerIndex } from '../lib/editor/decorationEdits';
import { type EffectiveLockResolution, type ResolvedLayerViewState, resolveLayerViewState } from '../lib/editor/layerViewState';
import { createLayerViewStore, type LayerViewStateStore } from '../store/layerViewStore';
import type { ReferenceImageLayer } from '../types/referenceImage';
import type { RoleDocument } from '../types/role';
import type { GlobalHistoryController } from './useGlobalHistory';

export type { LayerViewStateStore };

export function useLayerViewStateStore(history?: GlobalHistoryController): LayerViewStateStore {
  const historyRef = useRef(history);
  historyRef.current = history;
  const [store] = useState(() => createLayerViewStore(() => historyRef.current));
  return useStore(store);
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
    // biome-ignore lint/correctness/useExhaustiveDependencies: decoIndex + groups capture structural membership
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
