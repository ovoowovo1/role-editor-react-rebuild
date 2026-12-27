import { useCommittedRef } from './useCommittedRef';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type { DecorationLayer, RoleDocument, TransformValues } from '../types/role';
import {
  applyGroupParentToItem,
  snapshotGroupSelection,
  snapshotKeyFromIds,
  type DecoGroupParentTransform,
  type DecoGroupSnapshot
} from '../lib/editor/decoGroupTransform';
import {
  getFirstSelected,
  orderedSelectedDecorations
} from '../lib/editor/editorRoleUtils';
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

function matchesDerivedTransform(
  actual: DecorationLayer,
  derived: { scaleX: number; scaleY: number; rotation: number }
): boolean {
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

  const setCurrentGroupSnapshot = useCallback((next: DecoGroupSnapshot | null, idsRef: string[] | null = null) => {
    groupSnapshotRef.current = next;
    groupSnapshotIdsRef.current = next ? idsRef : null;
    setGroupSnapshot(next);
  }, []);

  const setCurrentGroupTransform = useCallback((next: DecoGroupParentTransform) => {
    groupTransformRef.current = next;
    setGroupTransform(next);
  }, []);

  const resetGroupTransform = useCallback(() => {
    setCurrentGroupTransform(makeDefaultGroupTransform());
  }, [setCurrentGroupTransform]);

  const selectionKey = useMemo(() => {
    if (selectedDecorationIds.length > LARGE_SELECTION_SNAPSHOT_CAP) return '';
    return snapshotKeyFromIds(selectedDecorationIds);
  }, [selectedDecorationIds]);
  const selectedDecorationCount = selectedDecorationIds.length;
  const snapshotSelectionIds = useMemo(() => (selectionKey ? selectionKey.split('|') : []), [selectionKey]);

  useEffect(() => {
    if (selectedDecorationCount < 2) {
      setCurrentGroupSnapshot(null);
      resetGroupTransform();
      return;
    }
    if (selectedDecorationCount > LARGE_SELECTION_SNAPSHOT_CAP) {
      setCurrentGroupSnapshot(null);
      resetGroupTransform();
      return;
    }
    const currentRole = roleRef.current;
    const ordered = orderedSelectedDecorations(currentRole, snapshotSelectionIds);
    const snapshot = snapshotGroupSelection(ordered);
    setCurrentGroupSnapshot(snapshot);
    resetGroupTransform();
  }, [resetGroupTransform, roleRef, selectedDecorationCount, setCurrentGroupSnapshot, snapshotSelectionIds]);

  const editValues = useMemo<TransformValues>(
    () => editValuesForGroupTransform(role, selectedDecorationIds, groupSnapshot, groupTransform),
    [role, selectedDecorationIds, groupSnapshot, groupTransform]
  );

  const groupScaleBounds = useMemo(() => groupScaleBoundsForSnapshot(groupSnapshot), [groupSnapshot]);
  const scaleBounds = useMemo(
    () => selectionScaleBounds(selectedDecorations, groupScaleBounds),
    [groupScaleBounds, selectedDecorations]
  );
  const scaleBoundsRef = useCommittedRef(scaleBounds);

  const groupRatioBounds = useMemo(() => groupRatioBoundsForSnapshot(groupSnapshot), [groupSnapshot]);
  const ratioBounds = useMemo(
    () => selectionRatioBounds(selectedDecorations, groupRatioBounds),
    [groupRatioBounds, selectedDecorations]
  );

  const ensureGroupSnapshot = useCallback((): DecoGroupSnapshot | null => {
    if (selectedDecorationIds.length < 2) return null;
    const current = groupSnapshotRef.current;
    if (current) {
      if (groupSnapshotIdsRef.current === selectedDecorationIds) {
        return current;
      }
      if (current.key === snapshotKeyFromIds(selectedDecorationIds)) {
        groupSnapshotIdsRef.current = selectedDecorationIds;
        return current;
      }
    }
    const currentRole = roleRef.current;
    const ordered = orderedSelectedDecorations(currentRole, selectedDecorationIds);
    const snapshot = snapshotGroupSelection(ordered);
    scaleBoundsRef.current = selectionScaleBounds(
      selectedDecorationsRef.current,
      groupScaleBoundsForSnapshot(snapshot)
    );
    setCurrentGroupSnapshot(snapshot, selectedDecorationIds);
    resetGroupTransform();
    return snapshot;
  }, [resetGroupTransform, roleRef, selectedDecorationIds, setCurrentGroupSnapshot]);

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
