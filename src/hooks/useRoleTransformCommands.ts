import type { DecorationTransformTarget } from '../lib/editor/editorHistoryTypes';
import { useCallback, useMemo } from 'react';
import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import type { DecorationLayer, RoleDocument, TransformValues } from '../types/role';
import { transformValuesFromSingleDeco } from '../lib/editor/editorTransformUtils';
import { patchDecorationForSelectionDrag } from '../lib/editor/editorSelectionCommands';
import { selectionIdsForCommand } from '../lib/editor/editorRoleCommands';
import { useEditorGroupTransform } from './useEditorGroupTransform';

type SilentRoleUpdater = (updater: (current: RoleDocument) => RoleDocument) => void;

export function useRoleTransformCommands({
  role,
  roleRef,
  transientTransformBeforeRef,
  selectedDecorationIds,
  stableSelectedIds,
  baseSelectedDecorations,
  selectedIdsRef,
  applySilentRoleUpdate,
  applySilentTransformUpdate,
  commitRoleUpdate,
  withTransformHistory
}: {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  transientTransformBeforeRef: MutableRefObject<DecorationTransformTarget[] | null>;
  selectedDecorationIds: string[];
  stableSelectedIds: string[];
  baseSelectedDecorations: DecorationLayer[];
  selectedIdsRef: MutableRefObject<string[]>;
  applySilentRoleUpdate: SilentRoleUpdater;
  applySilentTransformUpdate: SilentRoleUpdater;
  commitRoleUpdate(updater: (current: RoleDocument) => RoleDocument, afterSelectionIds?: string[]): void;
  withTransformHistory(action: () => void, restoreIds?: string[]): void;
}) {
  const updateTransformRoleSilent = useCallback(
    (updater: (current: RoleDocument) => RoleDocument) => applySilentTransformUpdate(updater),
    [applySilentTransformUpdate]
  );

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
    transientTransformBeforeRef,
    selectedDecorationIds,
    selectedDecorations: baseSelectedDecorations,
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
      const selectionBefore = selectionIdsForCommand(stableSelectedIds, selectedIdsRef.current);

      const runUpdate = (current: RoleDocument) => {
        const selectedIds = selectionIdsForCommand(selectionBefore, selectedIdsRef.current);
        return patchDecorationForSelectionDrag(current, id, patch, selectedIds);
      };

      if (commit) commitRoleUpdate(runUpdate, selectionBefore);
      else applySilentRoleUpdate(runUpdate);
    },
    [applySilentRoleUpdate, commitRoleUpdate, selectedIdsRef, stableSelectedIds]
  );

  const updateSelectedTransform = useCallback(
    (patch: Partial<TransformValues>, commit?: boolean) => {
      const selectionBefore = selectionIdsForCommand(stableSelectedIds, selectedIdsRef.current);
      if (commit) withTransformHistory(() => updateSelectedTransformRaw(patch, false), selectionBefore);
      else updateSelectedTransformRaw(patch, commit);
    },
    [selectedIdsRef, stableSelectedIds, updateSelectedTransformRaw, withTransformHistory]
  );

  const nudgeSelected = useCallback(
    (dx: number, dy: number) => withTransformHistory(() => nudgeSelectedRaw(dx, dy, false)),
    [nudgeSelectedRaw, withTransformHistory]
  );

  const rotateSelectedBy = useCallback(
    (degrees: number) => withTransformHistory(() => rotateSelectedByRaw(degrees, false)),
    [rotateSelectedByRaw, withTransformHistory]
  );

  const scaleSelectedBy = useCallback(
    (amount: number) => withTransformHistory(() => scaleSelectedByRaw(amount, false)),
    [scaleSelectedByRaw, withTransformHistory]
  );

  const ratioSelectedBy = useCallback(
    (amount: number) => withTransformHistory(() => ratioSelectedByRaw(amount, false)),
    [ratioSelectedByRaw, withTransformHistory]
  );

  const flipSelected = useCallback(
    () => withTransformHistory(() => flipSelectedRaw(false)),
    [flipSelectedRaw, withTransformHistory]
  );

  const flipSelectedVertical = useCallback(
    () => withTransformHistory(() => flipSelectedVerticalRaw(false)),
    [flipSelectedVerticalRaw, withTransformHistory]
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
