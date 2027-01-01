import { useCommittedRef } from './useCommittedRef';
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useStableController } from './useStableController';
import type { DecorationLayer, RoleDocument, TransformValues } from '../types/role';
import {
  applyGroupParentToItem,
  snapshotGroupSelection,
  snapshotKeyFromIds,
  type DecoGroupParentTransform,
  type DecoGroupSnapshot
} from '../lib/editor/decoGroupTransform';
import { getFirstSelected, orderedSelectedDecorations } from '../lib/editor/editorRoleUtils';
import {
  editValuesForGroupTransform,
  groupRatioBoundsForSnapshot,
  groupScaleBoundsForSnapshot,
  makeDefaultGroupTransform,
  selectionRatioBounds,
  selectionScaleBounds,
  syncGroupTransformToActualFirstPosition
} from '../lib/editor/editorGroupTransformCommands';

const LARGE_SELECTION_SNAPSHOT_CAP = 80;
const DEG_TO_RAD = Math.PI / 180;

function matchesDerivedTransform(actual: DecorationLayer, derived: { scaleX: number; scaleY: number; rotation: number }): boolean {
  const actualRad = actual.rotation * DEG_TO_RAD;
  const derivedRad = derived.rotation * DEG_TO_RAD;
  const acos = Math.cos(actualRad);
  const asin = Math.sin(actualRad);
  const dcos = Math.cos(derivedRad);
  const dsin = Math.sin(derivedRad);
  // Compare 2x2 linear matrix entries so equivalent decompositions (e.g.
  // scaleX=-1, scaleY=1, rot=0 vs scaleX=1, scaleY=-1, rot=180) match.
  return (
    Math.abs(actual.scaleX * acos - derived.scaleX * dcos) <= 1e-3 &&
    Math.abs(actual.scaleX * asin - derived.scaleX * dsin) <= 1e-3 &&
    Math.abs(-actual.scaleY * asin + derived.scaleY * dsin) <= 1e-3 &&
    Math.abs(actual.scaleY * acos - derived.scaleY * dcos) <= 1e-3
  );
}

export function useEditorGroupTransformState({
  role,
  roleRef,
  selectedDecorationIds,
  selectedDecorations
}: {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  selectedDecorationIds: string[];
  selectedDecorations: DecorationLayer[];
}) {
  const [groupSnapshot, setGroupSnapshot] = useState<DecoGroupSnapshot | null>(null);
  const groupSnapshotRef = useRef<DecoGroupSnapshot | null>(null);
  const groupSnapshotIdsRef = useRef<string[] | null>(null);
  const selectedDecorationsRef = useCommittedRef(selectedDecorations);
  const [groupTransform, setGroupTransform] = useState<DecoGroupParentTransform>(() => makeDefaultGroupTransform());
  const groupTransformRef = useRef<DecoGroupParentTransform>(groupTransform);

  const selectionKey = selectedDecorationIds.length > LARGE_SELECTION_SNAPSHOT_CAP ? '' : snapshotKeyFromIds(selectedDecorationIds);
  const selectedDecorationCount = selectedDecorationIds.length;
  const snapshotSelectionIds = useMemo(() => (selectionKey ? selectionKey.split('|') : []), [selectionKey]);

  const editValues = useMemo<TransformValues>(
    () => editValuesForGroupTransform(role, selectedDecorationIds, groupSnapshot, groupTransform),
    [role, selectedDecorationIds, groupSnapshot, groupTransform]
  );

  const scaleBounds = useMemo(
    () => selectionScaleBounds(selectedDecorations, groupScaleBoundsForSnapshot(groupSnapshot)),
    [groupSnapshot, selectedDecorations]
  );
  const scaleBoundsRef = useCommittedRef(scaleBounds);

  const ratioBounds = useMemo(
    () => selectionRatioBounds(selectedDecorations, groupRatioBoundsForSnapshot(groupSnapshot)),
    [groupSnapshot, selectedDecorations]
  );

  const { setCurrentGroupSnapshot, setCurrentGroupTransform, resetGroupTransform, ensureGroupSnapshot } = useStableController(
    { roleRef, selectedDecorationIds },
    get => {
      const setCurrentGroupSnapshot = (next: DecoGroupSnapshot | null, idsRef: string[] | null = null) => {
        groupSnapshotRef.current = next;
        groupSnapshotIdsRef.current = next ? idsRef : null;
        setGroupSnapshot(next);
      };
      const setCurrentGroupTransform = (next: DecoGroupParentTransform) => {
        groupTransformRef.current = next;
        setGroupTransform(next);
      };
      const resetGroupTransform = () => setCurrentGroupTransform(makeDefaultGroupTransform());

      return {
        setCurrentGroupSnapshot,
        setCurrentGroupTransform,
        resetGroupTransform,
        ensureGroupSnapshot(): DecoGroupSnapshot | null {
          const { selectedDecorationIds: ids, roleRef: rRef } = get();
          if (ids.length < 2) return null;
          const current = groupSnapshotRef.current;
          if (current) {
            if (groupSnapshotIdsRef.current === ids) return current;
            if (current.key === snapshotKeyFromIds(ids)) {
              groupSnapshotIdsRef.current = ids;
              return current;
            }
          }
          const ordered = orderedSelectedDecorations(rRef.current, ids);
          const snapshot = snapshotGroupSelection(ordered);
          scaleBoundsRef.current = selectionScaleBounds(selectedDecorationsRef.current, groupScaleBoundsForSnapshot(snapshot));
          setCurrentGroupSnapshot(snapshot, ids);
          resetGroupTransform();
          return snapshot;
        }
      };
    }
  );

  useEffect(() => {
    if (selectedDecorationCount < 2 || selectedDecorationCount > LARGE_SELECTION_SNAPSHOT_CAP) {
      setCurrentGroupSnapshot(null);
      resetGroupTransform();
      return;
    }
    const ordered = orderedSelectedDecorations(roleRef.current, snapshotSelectionIds);
    setCurrentGroupSnapshot(snapshotGroupSelection(ordered));
    resetGroupTransform();
  }, [resetGroupTransform, roleRef, selectedDecorationCount, setCurrentGroupSnapshot, snapshotSelectionIds]);

  useEffect(() => {
    if (!groupSnapshot || selectedDecorationIds.length < 2) return;
    const first = getFirstSelected(role, selectedDecorationIds);
    if (!first) return;

    const derivedFirst = applyGroupParentToItem(groupTransformRef.current, groupSnapshot, first.id);
    if (!derivedFirst || !matchesDerivedTransform(first, derivedFirst)) {
      // External mutation (e.g. Undo/Redo or remote CRDT edit) diverged from the cached
      // group snapshot; re-anchor snapshot and reset group parent transform to identity.
      if (selectedDecorationIds.length > LARGE_SELECTION_SNAPSHOT_CAP) {
        setCurrentGroupSnapshot(null);
      } else {
        const ordered = orderedSelectedDecorations(role, selectedDecorationIds);
        setCurrentGroupSnapshot(snapshotGroupSelection(ordered));
      }
      resetGroupTransform();
      return;
    }

    const syncedTransform = syncGroupTransformToActualFirstPosition(groupTransformRef.current, groupSnapshot, first);
    if (syncedTransform !== groupTransformRef.current) {
      setCurrentGroupTransform(syncedTransform);
    }
  }, [groupSnapshot, resetGroupTransform, role, selectedDecorationIds, setCurrentGroupSnapshot, setCurrentGroupTransform]);

  return {
    editValues,
    groupTransformRef,
    scaleBounds,
    scaleBoundsRef,
    ensureGroupSnapshot,
    setCurrentGroupTransform,
    selectionScaleMin: scaleBounds.min,
    selectionScaleMax: scaleBounds.max,
    selectionRatioMin: ratioBounds.min,
    selectionRatioMax: ratioBounds.max
  };
}
