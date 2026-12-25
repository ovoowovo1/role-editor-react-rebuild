import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import {
  toggleLayerSelection
} from '../lib/editor/headLayerMutations';
import { selectedLayerIdsForGroup } from '../lib/editor/editorSelectionCommands';
import { layerIdsForRole } from '../lib/editor/layerOrdering';
import { selectionIdsToRestoreForRole } from '../lib/editor/editorRoleCommands';
import {
  decorationSelectionIndex, orderedIndexedDecorations, retainEqualArray,
  stableIndexedSelectionIds, validIndexedLayerIds, type DecorationSelectionIndex
} from '../lib/editor/editorSelectionIndex';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import type { RoleDocument } from '../types/role';

const EMPTY_SELECTION: string[] = [];

interface UseRoleSelectionOptions {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  activeRoleTxRef: { readonly current: ActiveRoleTransaction | null };
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
}

function useStableArray<T>(values: T[]): T[] {
  const previous = useRef(values);
  previous.current = retainEqualArray(previous.current, values);
  return previous.current;
}

export interface RoleSelectionState {
  selectedLayerIds: string[];
  setSelectedLayerIds: Dispatch<SetStateAction<string[]>>;
  selectedIdsRef: MutableRefObject<string[]>;
  selectedDecorationIds: string[];
  stableSelectedIds: string[];
  stableSelectedDecorations: RoleDocument['decorations'];
  baseSelectedDecorations: RoleDocument['decorations'];
  restoreSelection(ids: string[]): void;
  cancelPendingRestore(): void;
  selectDecoration(id: string, additive?: boolean): void;
  clearSelection(): void;
  selectMultipleDecorations(ids: string[]): void;
  selectAllDecorations(): void;
  selectGroup(groupId: string, additive?: boolean): void;
}

export function useRoleSelection({ role, roleRef, activeRoleTxRef, lockedLayerIdsRef }: UseRoleSelectionOptions): RoleSelectionState {
  const [selectedLayerIds, setSelectedLayerIds] = useState<string[]>([]);
  const selectedIdsRef = useRef<string[]>([]);
  const previousIndex = useRef<DecorationSelectionIndex>();
  const index = useMemo(() => {
    const next = decorationSelectionIndex(role.decorations, previousIndex.current);
    previousIndex.current = next;
    return next;
  }, [role.decorations]);

  const selectedDecorationIds = useStableArray(useMemo(
    () => selectedLayerIds.filter(id => index.positions.has(id)),
    [index, selectedLayerIds]
  ));

  useEffect(() => {
    setSelectedLayerIds((ids) => {
      const nextIds = validIndexedLayerIds(index, ids);
      return nextIds.length === ids.length ? ids : nextIds;
    });
  }, [index]);

  useEffect(() => {
    if (selectedLayerIds.length) {
      selectedIdsRef.current = selectedLayerIds;
    } else if (!activeRoleTxRef.current) {
      selectedIdsRef.current = [];
    }
  }, [activeRoleTxRef, selectedLayerIds]);

  const stableSelectedIds = useStableArray(useMemo(() => {
    const activeTx = activeRoleTxRef.current;
    return stableIndexedSelectionIds(
      index,
      selectedLayerIds,
      Boolean(activeTx),
      activeTx?.selectionBefore ?? EMPTY_SELECTION,
      selectedIdsRef.current
    );
  }, [activeRoleTxRef, index, selectedLayerIds]));
  const stableSelectedIdsRef = useRef<string[]>(stableSelectedIds);
  stableSelectedIdsRef.current = stableSelectedIds;

  const stableSelectedDecorations = useStableArray(useMemo(
    () => orderedIndexedDecorations(role.decorations, index, stableSelectedIds),
    [role.decorations, index, stableSelectedIds]
  ));

  const baseSelectedDecorations = useStableArray(useMemo(
    () => orderedIndexedDecorations(role.decorations, index, selectedDecorationIds),
    [role.decorations, index, selectedDecorationIds]
  ));

  const restoreTimerRef = useRef<number | null>(null);
  const cancelPendingRestore = useCallback(() => {
    if (restoreTimerRef.current !== null) {
      window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingRestore, [cancelPendingRestore]);

  const restoreSelection = useCallback(
    (ids: string[]) => {
      cancelPendingRestore();
      const nextIds = [...new Set(ids.filter(Boolean))];
      if (!nextIds.length) return;
      restoreTimerRef.current = window.setTimeout(() => {
        restoreTimerRef.current = null;
        const stillValid = selectionIdsToRestoreForRole(roleRef.current, nextIds);
        if (!stillValid.length) return;
        selectedIdsRef.current = stillValid;
        setSelectedLayerIds(stillValid);
      }, 0);
    },
    [cancelPendingRestore, roleRef]
  );

  const selectDecoration = useCallback(
    (id: string, additive = false) => {
      cancelPendingRestore();
      const currentStable = stableSelectedIdsRef.current;
      const isAlreadyInMultiSelection = !additive && currentStable.length > 1 && currentStable.includes(id);
      if (isAlreadyInMultiSelection) return;

      setSelectedLayerIds((current) => {
        if (id === HEAD_LAYER_ID) return toggleLayerSelection(current, [HEAD_LAYER_ID], additive);
        return toggleLayerSelection(current, [id], additive);
      });
    },
    [cancelPendingRestore]
  );

  const clearSelection = useCallback(() => {
    cancelPendingRestore();
    selectedIdsRef.current = [];
    setSelectedLayerIds([]);
  }, [cancelPendingRestore]);

  const selectMultipleDecorations = useCallback((ids: string[]) => {
    cancelPendingRestore();
    selectedIdsRef.current = ids;
    setSelectedLayerIds(ids);
  }, [cancelPendingRestore]);

  const selectAllDecorations = useCallback(() => {
    const locked = lockedLayerIdsRef?.current;
    const ids = layerIdsForRole(roleRef.current);
    selectMultipleDecorations(locked?.size ? ids.filter((id) => !locked.has(id)) : ids);
  }, [lockedLayerIdsRef, roleRef, selectMultipleDecorations]);

  const selectGroup = useCallback(
    (groupId: string, additive = false) => {
      cancelPendingRestore();
      const ids = selectedLayerIdsForGroup(roleRef.current, groupId);
      if (!ids.length) return;
      setSelectedLayerIds((current) => toggleLayerSelection(current, ids, additive));
    },
    [cancelPendingRestore, roleRef]
  );

  return {
    selectedLayerIds,
    setSelectedLayerIds,
    selectedIdsRef,
    selectedDecorationIds,
    stableSelectedIds,
    stableSelectedDecorations,
    baseSelectedDecorations,
    restoreSelection,
    cancelPendingRestore,
    selectDecoration,
    clearSelection,
    selectMultipleDecorations,
    selectAllDecorations,
    selectGroup
  };
}
