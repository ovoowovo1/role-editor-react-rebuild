import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import { useCallback, type MutableRefObject } from 'react';
import type { RoleDocument, TransformValues } from '../types/role';
import type {
  DecoGroupParentTransform,
  DecoGroupSnapshot
} from '../lib/editor/decoGroupTransform';
import {
  getFirstSelected,
  positionRangeFromRole
} from '../lib/editor/editorRoleUtils';
import {
  applyGroupTransformToSelectedRole,
  applyGroupTranslation,
  groupTranslationForPatch,
  applySingleTransformPatchToSelectedRole,
  nextGroupTransformForNudge,
  nextGroupTransformForPatch,
  nudgeSelectedRole,
  syncGroupTransformToActualFirstPosition,
  type ValueBounds
} from '../lib/editor/editorGroupTransformCommands';
import { useEditorGroupTransformAdjustCommands } from './useEditorGroupTransformAdjustCommands';

type UpdateRole = (updater: (current: RoleDocument) => RoleDocument, commit?: boolean) => void;

export function useEditorGroupTransformCommands({
  role,
  roleRef,
  activeRoleTxRef,
  selectedDecorationIds,
  updateRole,
  groupTransformRef,
  scaleBounds,
  ensureGroupSnapshot,
  setCurrentGroupTransform
}: {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  activeRoleTxRef: { readonly current: ActiveRoleTransaction | null };
  selectedDecorationIds: string[];
  updateRole: UpdateRole;
  groupTransformRef: MutableRefObject<DecoGroupParentTransform>;
  scaleBounds: ValueBounds;
  ensureGroupSnapshot(): DecoGroupSnapshot | null;
  setCurrentGroupTransform(next: DecoGroupParentTransform): void;
}) {
  const updateSelectedTransform = useCallback(
    (patch: Partial<TransformValues>, commit = true) => {
      const snapshot = ensureGroupSnapshot();
      const isMultiSelect = selectedDecorationIds.length > 1 && !!snapshot;

      if (isMultiSelect && snapshot) {
        const currentRole = roleRef.current;
        const first = getFirstSelected(currentRole, selectedDecorationIds);
        if (!first) return;

        const currentGroupTransform = syncGroupTransformToActualFirstPosition(groupTransformRef.current, snapshot, first);
        const positionOnly = (patch.posX !== undefined || patch.posY !== undefined) &&
          patch.rotate === undefined && patch.scale === undefined && patch.ratio === undefined;
        if (positionOnly) {
          // A shared offset preserves each item's dimensions and avoids rounding through the group matrix.
          const rawBaseline = activeRoleTxRef.current?.transformTargetsBefore ?? null;
          const selectedIdSet = rawBaseline ? new Set(selectedDecorationIds) : null;
          const filteredBaseline = rawBaseline && selectedIdSet
            ? rawBaseline.filter(item => selectedIdSet.has(item.id))
            : null;
          const completeBaseline = filteredBaseline && filteredBaseline.length === selectedDecorationIds.length
            ? filteredBaseline
            : null;
          const origin = completeBaseline?.find(item => item.id === first.id);
          const origins = origin && completeBaseline
            ? new Map(completeBaseline.map(item => [item.id, item]))
            : undefined;
          const { dx, dy } = groupTranslationForPatch(
            currentGroupTransform, snapshot, origin ?? first, patch, positionRangeFromRole(currentRole),
            origins ? completeBaseline : null
          );
          setCurrentGroupTransform({
            ...currentGroupTransform,
            dx: currentGroupTransform.dx + ((origin?.x ?? first.x) + dx - first.x),
            dy: currentGroupTransform.dy + ((origin?.y ?? first.y) + dy - first.y)
          });
          updateRole(current => applyGroupTranslation(current, selectedDecorationIds, dx, dy, origins), commit);
          return;
        }
        const boundedGroupTransform = nextGroupTransformForPatch({
          currentTransform: currentGroupTransform,
          snapshot,
          first,
          patch,
          scaleBounds,
          positionRange: positionRangeFromRole(currentRole)
        });

        setCurrentGroupTransform(boundedGroupTransform);

        updateRole(
          (current) => applyGroupTransformToSelectedRole(current, selectedDecorationIds, snapshot, boundedGroupTransform),
          commit
        );
        return;
      }

      updateRole((current) => applySingleTransformPatchToSelectedRole(current, selectedDecorationIds, patch), commit);
    },
    [activeRoleTxRef, ensureGroupSnapshot, groupTransformRef, roleRef, scaleBounds, selectedDecorationIds, setCurrentGroupTransform, updateRole]
  );

  const nudgeSelected = useCallback(
    (dx: number, dy: number, commit = true) => {
      const snapshot = ensureGroupSnapshot();
      if (snapshot && selectedDecorationIds.length > 1) {
        const first = getFirstSelected(roleRef.current, selectedDecorationIds);
        const currentGroupTransform = first
          ? syncGroupTransformToActualFirstPosition(groupTransformRef.current, snapshot, first)
          : groupTransformRef.current;
        const boundedParent = nextGroupTransformForNudge(
          currentGroupTransform,
          snapshot,
          dx,
          dy,
          positionRangeFromRole(roleRef.current)
        );
        updateRole(
          (current) => applyGroupTransformToSelectedRole(current, selectedDecorationIds, snapshot, boundedParent),
          commit
        );
        setCurrentGroupTransform(boundedParent);
        return;
      }
      updateRole((current) => nudgeSelectedRole(current, selectedDecorationIds, dx, dy), commit);
    },
    [ensureGroupSnapshot, groupTransformRef, roleRef, selectedDecorationIds, setCurrentGroupTransform, updateRole]
  );

  const adjustCommands = useEditorGroupTransformAdjustCommands({
    role,
    roleRef,
    selectedDecorationIds,
    updateRole,
    groupTransformRef,
    ensureGroupSnapshot,
    setCurrentGroupTransform,
    updateSelectedTransform
  });

  return {
    updateSelectedTransform,
    nudgeSelected,
    ...adjustCommands
  };
}
