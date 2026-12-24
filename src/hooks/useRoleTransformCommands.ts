import { useCallback, useMemo } from 'react';
import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import type { DecorationLayer, RoleDocument, TransformValues } from '../types/role';
import { transformValuesFromSingleDeco } from '../lib/editor/editorTransformUtils';
import { selectionIdsForCommand } from '../lib/editor/editorRoleCommands';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import { useEditorGroupTransform } from './useEditorGroupTransform';

type SilentRoleUpdater = (updater: (current: RoleDocument) => RoleDocument) => void;

export function useRoleTransformCommands({
  role,
  roleRef,
  activeRoleTxRef,
  selectedDecorationIds,
  stableSelectedIds,
  baseSelectedDecorations,
  selectedIdsRef,
  commitDirectDecorationPatch,
  applySilentTransformUpdate,
  withTransformHistory,
  lockedLayerIds,
  lockedLayerIdsRef
}: {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  activeRoleTxRef: { readonly current: ActiveRoleTransaction | null };
  selectedDecorationIds: string[];
  stableSelectedIds: string[];
  baseSelectedDecorations: DecorationLayer[];
  selectedIdsRef: MutableRefObject<string[]>;
  commitDirectDecorationPatch(
    id: string,
    patch: Partial<DecorationLayer>,
    selectedIds: string[],
    commit: boolean
  ): void;
  applySilentTransformUpdate: SilentRoleUpdater;
  withTransformHistory(action: () => void, restoreIds?: string[]): void;
  lockedLayerIds?: ReadonlySet<string>;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
}) {
  const updateTransformRoleSilent = useCallback(
    (updater: (current: RoleDocument) => RoleDocument) => applySilentTransformUpdate(updater),
    [applySilentTransformUpdate]
  );

  const editableSelectedDecorationIds = useMemo(
    () => (lockedLayerIds?.size
      ? selectedDecorationIds.filter((id) => !lockedLayerIds.has(id))
      : selectedDecorationIds),
    [lockedLayerIds, selectedDecorationIds]
  );
  const editableBaseSelectedDecorations = useMemo(
    () => (lockedLayerIds?.size
      ? baseSelectedDecorations.filter((deco) => !lockedLayerIds.has(deco.id))
      : baseSelectedDecorations),
    [baseSelectedDecorations, lockedLayerIds]
  );
  const hasUnlockedSelection = useCallback(() => {
    const locked = lockedLayerIdsRef?.current;
    const ids = selectionIdsForCommand(stableSelectedIds, selectedIdsRef.current);
    return ids.some((id) => id !== HEAD_LAYER_ID && !locked?.has(id));
  }, [lockedLayerIdsRef, selectedIdsRef, stableSelectedIds]);

  const {
    editValues: editValuesRaw,
    selectionScaleMin,
    selectionScaleMax,
    selectionRatioMin,
    selectionRatioMax,
    updateSelectedTransform: updateSelectedTransformRaw,
    nudgeSelected: nudgeSelectedRaw,
    rotateSelectedBy: rotateSelectedByRaw,
    scaleSelectedBy: scaleSelectedByRaw,
    ratioSelectedBy: ratioSelectedByRaw,
    flipSelected: flipSelectedRaw,
    flipSelectedVertical: flipSelectedVerticalRaw
  } = useEditorGroupTransform({
    role,
    roleRef,
    activeRoleTxRef,
    selectedDecorationIds: editableSelectedDecorationIds,
    selectedDecorations: editableBaseSelectedDecorations,
    updateRole: updateTransformRoleSilent
  });

  const editValues = useMemo<TransformValues>(() => {
    const decoIds = stableSelectedIds.filter((id) => id !== HEAD_LAYER_ID);
    if (decoIds.length === 1) {
      const deco = role.decorations.find((item) => item.id === decoIds[0]);
      if (deco) return transformValuesFromSingleDeco(deco);
    }
    return editValuesRaw;
  }, [editValuesRaw, role.decorations, stableSelectedIds]);

  const updateDecoration = useCallback(
    (id: string, patch: Partial<DecorationLayer>, commit?: boolean) => {
      if (lockedLayerIdsRef?.current.has(id)) return;
      const selectionBefore = selectionIdsForCommand(stableSelectedIds, selectedIdsRef.current);
      const selectedIds = selectionIdsForCommand(selectionBefore, selectedIdsRef.current);
      commitDirectDecorationPatch(id, patch, selectedIds, Boolean(commit));
    },
    [commitDirectDecorationPatch, lockedLayerIdsRef, selectedIdsRef, stableSelectedIds]
  );

  const updateSelectedTransform = useCallback(
    (patch: Partial<TransformValues>, commit?: boolean) => {
      if (!hasUnlockedSelection()) return;
      const selectionBefore = selectionIdsForCommand(stableSelectedIds, selectedIdsRef.current);
      if (commit) withTransformHistory(() => updateSelectedTransformRaw(patch, false), selectionBefore);
      else updateSelectedTransformRaw(patch, commit);
    },
    [hasUnlockedSelection, selectedIdsRef, stableSelectedIds, updateSelectedTransformRaw, withTransformHistory]
  );

  const nudgeSelected = useCallback(
    (dx: number, dy: number) => {
      if (!hasUnlockedSelection()) return;
      withTransformHistory(() => nudgeSelectedRaw(dx, dy, false));
    },
    [hasUnlockedSelection, nudgeSelectedRaw, withTransformHistory]
  );

  const rotateSelectedBy = useCallback(
    (degrees: number) => {
      if (!hasUnlockedSelection()) return;
      withTransformHistory(() => rotateSelectedByRaw(degrees, false));
    },
    [hasUnlockedSelection, rotateSelectedByRaw, withTransformHistory]
  );

  const scaleSelectedBy = useCallback(
    (amount: number) => {
      if (!hasUnlockedSelection()) return;
      withTransformHistory(() => scaleSelectedByRaw(amount, false));
    },
    [hasUnlockedSelection, scaleSelectedByRaw, withTransformHistory]
  );

  const ratioSelectedBy = useCallback(
    (amount: number) => {
      if (!hasUnlockedSelection()) return;
      withTransformHistory(() => ratioSelectedByRaw(amount, false));
    },
    [hasUnlockedSelection, ratioSelectedByRaw, withTransformHistory]
  );

  const flipSelected = useCallback(
    () => {
      if (!hasUnlockedSelection()) return;
      withTransformHistory(() => flipSelectedRaw(false));
    },
    [flipSelectedRaw, hasUnlockedSelection, withTransformHistory]
  );

  const flipSelectedVertical = useCallback(
    () => {
      if (!hasUnlockedSelection()) return;
      withTransformHistory(() => flipSelectedVerticalRaw(false));
    },
    [flipSelectedVerticalRaw, hasUnlockedSelection, withTransformHistory]
  );

  return {
    editValues,
    selectionScaleMin,
    selectionScaleMax,
    selectionRatioMin,
    selectionRatioMax,
    updateDecoration,
    updateSelectedTransform,
    nudgeSelected,
    rotateSelectedBy,
    scaleSelectedBy,
    ratioSelectedBy,
    flipSelected,
    flipSelectedVertical
  };
}
