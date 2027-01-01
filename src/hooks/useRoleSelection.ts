import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { selectionIdsToRestoreForRole } from '../lib/editor/editorRoleCommands';
import { selectedLayerIdsForGroup } from '../lib/editor/editorSelectionCommands';
import {
  type DecorationSelectionIndex,
  decorationSelectionIndex,
  orderedIndexedDecorations,
  stableIndexedSelectionIds,
  validIndexedLayerIds
} from '../lib/editor/editorSelectionIndex';
import { toggleLayerSelection } from '../lib/editor/headLayerMutations';
import { layerIdsForRole } from '../lib/editor/layerOrdering';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import type { RoleDocument } from '../types/role';
import { useCommittedRef } from './useCommittedRef';
import { useStableArray } from './useStableArray';
import { useStableController } from './useStableController';

const EMPTY_SELECTION: string[] = [];

interface UseRoleSelectionOptions {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  activeRoleTxRef: { readonly current: ActiveRoleTransaction | null };
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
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

function sameStringIds(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function useRoleSelection(options: UseRoleSelectionOptions): RoleSelectionState {
  const { role, activeRoleTxRef } = options;
  const [selectedLayerIds, setSelectedLayerIds] = useState<string[]>([]);
  const selectedLayerIdsRef = useCommittedRef(selectedLayerIds);
  const selectedIdsRef = useRef<string[]>([]);
  const previousIndex = useRef<DecorationSelectionIndex>();
  const index = useMemo(() => decorationSelectionIndex(role.decorations, previousIndex.current), [role.decorations]);
  useLayoutEffect(() => {
    previousIndex.current = index;
  }, [index]);

  const selectedDecorationIds = useStableArray(selectedLayerIds.filter(id => index.positions.has(id)));

  useEffect(() => {
    setSelectedLayerIds(ids => {
      const nextIds = validIndexedLayerIds(index, ids);
      return nextIds.length === ids.length ? ids : nextIds;
    });
  }, [index]);

  useLayoutEffect(() => {
    if (selectedLayerIds.length) {
      selectedIdsRef.current = selectedLayerIds;
    } else if (!activeRoleTxRef.current) {
      selectedIdsRef.current = [];
    }
  }, [activeRoleTxRef, selectedLayerIds]);

  const activeTx = activeRoleTxRef.current;
  const stableSelectedIds = useStableArray(
    stableIndexedSelectionIds(index, selectedLayerIds, Boolean(activeTx), activeTx?.selectionBefore ?? EMPTY_SELECTION, selectedIdsRef.current)
  );
  const stableSelectedIdsRef = useCommittedRef(stableSelectedIds);

  const stableSelectedDecorations = useStableArray(orderedIndexedDecorations(role.decorations, index, stableSelectedIds));
  const baseSelectedDecorations = useStableArray(
    sameStringIds(stableSelectedIds, selectedDecorationIds)
      ? stableSelectedDecorations
      : orderedIndexedDecorations(role.decorations, index, selectedDecorationIds)
  );

  const restoreTimerRef = useRef<number | null>(null);
  const actions = useStableController(options, get => {
    const cancelPendingRestore = () => {
      if (restoreTimerRef.current !== null) {
        window.clearTimeout(restoreTimerRef.current);
        restoreTimerRef.current = null;
      }
    };

    const selectMultipleDecorations = (ids: string[]) => {
      cancelPendingRestore();
      selectedLayerIdsRef.current = ids;
      selectedIdsRef.current = ids;
      setSelectedLayerIds(ids);
    };

    return {
      cancelPendingRestore,
      restoreSelection(ids: string[]) {
        cancelPendingRestore();
        const nextIds = [...new Set(ids.filter(Boolean))];
        if (!nextIds.length) return;
        restoreTimerRef.current = window.setTimeout(() => {
          restoreTimerRef.current = null;
          const stillValid = selectionIdsToRestoreForRole(get().roleRef.current, nextIds);
          if (!stillValid.length) return;
          selectedLayerIdsRef.current = stillValid;
          selectedIdsRef.current = stillValid;
          setSelectedLayerIds(stillValid);
        }, 0);
      },
      selectDecoration(id: string, additive = false) {
        cancelPendingRestore();
        const currentStable = stableSelectedIdsRef.current;
        if (!additive && currentStable.length > 1 && currentStable.includes(id)) return;
        const next = toggleLayerSelection(selectedLayerIdsRef.current, [id], additive);
        selectedLayerIdsRef.current = next;
        selectedIdsRef.current = next;
        setSelectedLayerIds(next);
      },
      clearSelection() {
        cancelPendingRestore();
        selectedLayerIdsRef.current = [];
        selectedIdsRef.current = [];
        setSelectedLayerIds([]);
      },
      selectMultipleDecorations,
      selectAllDecorations() {
        const { lockedLayerIdsRef, roleRef } = get();
        const locked = lockedLayerIdsRef?.current;
        const ids = layerIdsForRole(roleRef.current);
        selectMultipleDecorations(locked?.size ? ids.filter(id => !locked.has(id)) : ids);
      },
      selectGroup(groupId: string, additive = false) {
        cancelPendingRestore();
        const ids = selectedLayerIdsForGroup(get().roleRef.current, groupId);
        if (!ids.length) return;
        const next = toggleLayerSelection(selectedLayerIdsRef.current, ids, additive);
        selectedLayerIdsRef.current = next;
        selectedIdsRef.current = next;
        setSelectedLayerIds(next);
      }
    };
  });

  useEffect(() => actions.cancelPendingRestore, [actions]);

  return {
    selectedLayerIds,
    setSelectedLayerIds,
    selectedIdsRef,
    selectedDecorationIds,
    stableSelectedIds,
    stableSelectedDecorations,
    baseSelectedDecorations,
    ...actions
  };
}
