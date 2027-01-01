import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import { selectionIdsForCommand } from '../lib/editor/editorRoleCommands';
import { getFirstSelected } from '../lib/editor/editorRoleUtils';
import { transformValuesFromSingleDeco } from '../lib/editor/editorTransformUtils';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import type { DecorationLayer, RoleDocument, TransformValues } from '../types/role';
import { useEditorGroupTransform } from './useEditorGroupTransform';
import { useStableArray } from './useStableArray';
import { useStableController } from './useStableController';

type SilentRoleUpdater = (updater: (current: RoleDocument) => RoleDocument) => void;

export function useRoleTransformCommands(options: {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  activeRoleTxRef: { readonly current: ActiveRoleTransaction | null };
  selectedDecorationIds: string[];
  stableSelectedIds: string[];
  baseSelectedDecorations: DecorationLayer[];
  selectedIdsRef: MutableRefObject<string[]>;
  commitDirectDecorationPatch(id: string, patch: Partial<DecorationLayer>, selectedIds: string[], commit: boolean): void;
  applySilentTransformUpdate: SilentRoleUpdater;
  withTransformHistory(action: () => void, restoreIds?: string[]): void;
  lockedLayerIds?: ReadonlySet<string>;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
}) {
  const { role, roleRef, activeRoleTxRef, selectedDecorationIds, stableSelectedIds, baseSelectedDecorations, applySilentTransformUpdate, lockedLayerIds } =
    options;

  const editableSelectedDecorationIds = useStableArray(
    lockedLayerIds?.size ? selectedDecorationIds.filter(id => !lockedLayerIds.has(id)) : selectedDecorationIds
  );
  const editableBaseSelectedDecorations = useStableArray(
    lockedLayerIds?.size ? baseSelectedDecorations.filter(deco => !lockedLayerIds.has(deco.id)) : baseSelectedDecorations
  );

  const groupTransform = useEditorGroupTransform({
    role,
    roleRef,
    activeRoleTxRef,
    selectedDecorationIds: editableSelectedDecorationIds,
    selectedDecorations: editableBaseSelectedDecorations,
    updateRole: applySilentTransformUpdate
  });

  const decoIds = stableSelectedIds.filter(id => id !== HEAD_LAYER_ID);
  const singleDeco = decoIds.length === 1 ? getFirstSelected(role, decoIds) : null;
  const editValues: TransformValues = singleDeco
    ? transformValuesFromSingleDeco(singleDeco)
    : editableBaseSelectedDecorations.length === 0 && baseSelectedDecorations.length > 0
      ? transformValuesFromSingleDeco(baseSelectedDecorations[0])
      : groupTransform.editValues;

  const actions = useStableController({ ...options, groupTransform }, get => {
    const hasUnlockedSelection = () => {
      const { lockedLayerIdsRef, stableSelectedIds: stableIds, selectedIdsRef } = get();
      const locked = lockedLayerIdsRef?.current;
      const ids = selectionIdsForCommand(stableIds, selectedIdsRef.current);
      return ids.some(id => id !== HEAD_LAYER_ID && !locked?.has(id));
    };

    return {
      updateDecoration(id: string, patch: Partial<DecorationLayer>, commit?: boolean) {
        const { lockedLayerIdsRef, stableSelectedIds: stableIds, selectedIdsRef, commitDirectDecorationPatch } = get();
        const locked = lockedLayerIdsRef?.current;
        if (locked?.has(id)) return;
        const selectedIds = selectionIdsForCommand(stableIds, selectedIdsRef.current);
        const unlockedSelectedIds = locked?.size ? selectedIds.filter(selectedId => !locked.has(selectedId)) : selectedIds;
        commitDirectDecorationPatch(id, patch, unlockedSelectedIds, Boolean(commit));
      },
      updateSelectedTransform(patch: Partial<TransformValues>, commit?: boolean) {
        if (!hasUnlockedSelection()) return;
        const { stableSelectedIds: stableIds, selectedIdsRef, withTransformHistory, groupTransform: gt } = get();
        const selectionBefore = selectionIdsForCommand(stableIds, selectedIdsRef.current);
        if (commit) withTransformHistory(() => gt.updateSelectedTransform(patch, false), selectionBefore);
        else gt.updateSelectedTransform(patch, commit);
      },
      nudgeSelected(dx: number, dy: number) {
        if (!hasUnlockedSelection()) return;
        const { withTransformHistory, groupTransform: gt } = get();
        withTransformHistory(() => gt.nudgeSelected(dx, dy, false));
      },
      rotateSelectedBy(degrees: number) {
        if (!hasUnlockedSelection()) return;
        const { withTransformHistory, groupTransform: gt } = get();
        withTransformHistory(() => gt.rotateSelectedBy(degrees, false));
      },
      scaleSelectedBy(amount: number) {
        if (!hasUnlockedSelection()) return;
        const { withTransformHistory, groupTransform: gt } = get();
        withTransformHistory(() => gt.scaleSelectedBy(amount, false));
      },
      ratioSelectedBy(amount: number) {
        if (!hasUnlockedSelection()) return;
        const { withTransformHistory, groupTransform: gt } = get();
        withTransformHistory(() => gt.ratioSelectedBy(amount, false));
      },
      flipSelected() {
        if (!hasUnlockedSelection()) return;
        const { withTransformHistory, groupTransform: gt } = get();
        withTransformHistory(() => gt.flipSelected(false));
      },
      flipSelectedVertical() {
        if (!hasUnlockedSelection()) return;
        const { withTransformHistory, groupTransform: gt } = get();
        withTransformHistory(() => gt.flipSelectedVertical(false));
      }
    };
  });

  return {
    editValues,
    selectionScaleMin: groupTransform.selectionScaleMin,
    selectionScaleMax: groupTransform.selectionScaleMax,
    selectionRatioMin: groupTransform.selectionRatioMin,
    selectionRatioMax: groupTransform.selectionRatioMax,
    ...actions
  };
}
