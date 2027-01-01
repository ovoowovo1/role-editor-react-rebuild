import type { MutableRefObject } from 'react';
import type { DecoGroupParentTransform, DecoGroupSnapshot } from '../lib/editor/decoGroupTransform';
import {
  applyGroupTransformToSelectedRole,
  flipSelectedRole,
  nextGroupTransformForFlip,
  syncGroupTransformToActualFirstPosition
} from '../lib/editor/editorGroupTransformCommands';
import { getFirstSelected } from '../lib/editor/editorRoleUtils';
import { normalizeDegrees } from '../lib/math';
import type { RoleDocument, TransformValues } from '../types/role';
import { useStableController } from './useStableController';

type UpdateRole = (updater: (current: RoleDocument) => RoleDocument, commit?: boolean) => void;

export function useEditorGroupTransformAdjustCommands(options: {
  roleRef: MutableRefObject<RoleDocument>;
  selectedDecorationIds: string[];
  updateRole: UpdateRole;
  groupTransformRef: MutableRefObject<DecoGroupParentTransform>;
  ensureGroupSnapshot(): DecoGroupSnapshot | null;
  setCurrentGroupTransform(next: DecoGroupParentTransform): void;
  updateSelectedTransform(patch: Partial<TransformValues>, commit?: boolean): void;
}) {
  return useStableController(options, get => {
    const flipByAxis = (axis: 'horizontal' | 'vertical', commit = true) => {
      const { ensureGroupSnapshot, selectedDecorationIds, roleRef, groupTransformRef, updateRole, setCurrentGroupTransform } = get();
      const snapshot = ensureGroupSnapshot();
      if (snapshot && selectedDecorationIds.length > 1) {
        const first = getFirstSelected(roleRef.current, selectedDecorationIds);
        const currentGroupTransform = first ? syncGroupTransformToActualFirstPosition(groupTransformRef.current, snapshot, first) : groupTransformRef.current;
        const nextParent = nextGroupTransformForFlip(currentGroupTransform, axis);
        updateRole(current => applyGroupTransformToSelectedRole(current, selectedDecorationIds, snapshot, nextParent), commit);
        setCurrentGroupTransform(nextParent);
        return;
      }
      updateRole(current => flipSelectedRole(current, selectedDecorationIds, axis), commit);
    };

    return {
      rotateSelectedBy(degrees: number, commit = true) {
        const { ensureGroupSnapshot, selectedDecorationIds, groupTransformRef, roleRef, updateSelectedTransform } = get();
        const snapshot = ensureGroupSnapshot();
        const current =
          snapshot && selectedDecorationIds.length > 1
            ? groupTransformRef.current.rotationDeg
            : (getFirstSelected(roleRef.current, selectedDecorationIds)?.rotation ?? 0);
        updateSelectedTransform({ rotate: normalizeDegrees(current + degrees) }, commit);
      },
      scaleSelectedBy(amount: number, commit = true) {
        const { ensureGroupSnapshot, selectedDecorationIds, groupTransformRef, roleRef, updateSelectedTransform } = get();
        const snapshot = ensureGroupSnapshot();
        if (snapshot && selectedDecorationIds.length > 1) {
          const currentGroupTransform = groupTransformRef.current;
          const signX = currentGroupTransform.scaleX >= 0 ? 1 : -1;
          const target = Math.max(0, Math.abs(currentGroupTransform.scaleX) + amount);
          updateSelectedTransform({ scale: target * signX }, commit);
          return;
        }
        const first = getFirstSelected(roleRef.current, selectedDecorationIds);
        if (!first) return;
        const signX = first.scaleX >= 0 ? 1 : -1;
        const target = Math.max(0, Math.abs(first.scaleX) + amount);
        updateSelectedTransform({ scale: target * signX }, commit);
      },
      ratioSelectedBy(amount: number, commit = true) {
        const { ensureGroupSnapshot, selectedDecorationIds, groupTransformRef, roleRef, updateSelectedTransform } = get();
        const snapshot = ensureGroupSnapshot();
        if (snapshot && selectedDecorationIds.length > 1) {
          const currentGroupTransform = groupTransformRef.current;
          const ratio = Math.abs(currentGroupTransform.scaleY / (currentGroupTransform.scaleX || 1));
          updateSelectedTransform({ ratio: Math.max(0, ratio + amount) }, commit);
          return;
        }
        const first = getFirstSelected(roleRef.current, selectedDecorationIds);
        if (!first) return;
        const ratio = Math.abs(first.scaleY / (first.scaleX || 1));
        updateSelectedTransform({ ratio: Math.max(0, ratio + amount) }, commit);
      },
      flipSelected: (commit = true) => flipByAxis('horizontal', commit),
      flipSelectedVertical: (commit = true) => flipByAxis('vertical', commit)
    };
  });
}
