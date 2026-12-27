import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import type { DecorationTransformTarget } from '../lib/editor/editorHistoryTypes';
import { useCallback, useRef, type MutableRefObject } from 'react';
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

interface PositionBaselineCache {
  rawBaseline: readonly DecorationTransformTarget[];
  selectedDecorationIds: readonly string[];
  firstId: string;
  completeBaseline: DecorationTransformTarget[] | null;
  origin: DecorationTransformTarget | undefined;
  origins: Map<string, DecorationTransformTarget> | undefined;
}

export function useEditorGroupTransformCommands({
  role,
  roleRef,
  activeRoleTxRef,
  selectedDecorationIds,
  updateRole,
  groupTransformRef,
  scaleBounds,
  scaleBoundsRef,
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
  scaleBoundsRef?: { readonly current: ValueBounds };
  ensureGroupSnapshot(): DecoGroupSnapshot | null;
  setCurrentGroupTransform(next: DecoGroupParentTransform): void;
}) {
  const positionBaselineCacheRef = useRef<PositionBaselineCache | null>(null);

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
          let completeBaseline: DecorationTransformTarget[] | null = null;
          let origin: DecorationTransformTarget | undefined;
          let origins: Map<string, DecorationTransformTarget> | undefined;
          if (rawBaseline) {
            const cached = positionBaselineCacheRef.current;
            if (
              cached &&
              cached.rawBaseline === rawBaseline &&
              cached.selectedDecorationIds === selectedDecorationIds &&
              cached.firstId === first.id
            ) {
              completeBaseline = cached.completeBaseline;
              origin = cached.origin;
              origins = cached.origins;
            } else {
              const selectedIdSet = new Set(selectedDecorationIds);
              const filteredBaseline = rawBaseline.filter(item => selectedIdSet.has(item.id));
              completeBaseline = filteredBaseline.length === selectedDecorationIds.length
                ? filteredBaseline
                : null;
              origin = completeBaseline?.find(item => item.id === first.id);
              origins = origin && completeBaseline
                ? new Map(completeBaseline.map(item => [item.id, item]))
                : undefined;
              positionBaselineCacheRef.current = {
                rawBaseline,
                selectedDecorationIds,
                firstId: first.id,
                completeBaseline,
                origin,
                origins
              };
            }
          } else {
            positionBaselineCacheRef.current = null;
          }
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
          scaleBounds: scaleBoundsRef?.current ?? scaleBounds,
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
    [activeRoleTxRef, ensureGroupSnapshot, groupTransformRef, roleRef, scaleBounds, scaleBoundsRef, selectedDecorationIds, setCurrentGroupTransform, updateRole]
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
        const actualDx = boundedParent.dx - currentGroupTransform.dx;
        const actualDy = boundedParent.dy - currentGroupTransform.dy;
        updateRole(
          (current) => applyGroupTranslation(current, selectedDecorationIds, actualDx, actualDy),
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
