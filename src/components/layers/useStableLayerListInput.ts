import { useLayoutEffect, useMemo, useRef } from 'react';
import { decorationTransformsBetween } from '../../lib/editor/decorationEdits';
import { samePersistentDecorationArray } from '../../lib/editor/persistentDecorationArray';
import type { DecorationLayer } from '../../types/role';
import type { ReferenceImageLayer } from '../../types/referenceImage';

export function sameLayerListInput<T>(
  previous: readonly T[],
  next: readonly T[],
  sameItem: (left: T, right: T) => boolean
): boolean {
  return previous === next || (
    previous.length === next.length &&
    previous.every((item, index) => item === next[index] || sameItem(item, next[index]))
  );
}

type SameItem<T> = (left: T, right: T) => boolean;
type SameInput<T> = (left: readonly T[], right: readonly T[], sameItem: SameItem<T>) => boolean;

interface StableLayerListSnapshot<T> {
  source: readonly T[];
  stable: readonly T[];
  sameItem: SameItem<T>;
  sameInput: SameInput<T>;
}

/** An opt-in incremental comparator must be an equivalence relation.
 * Compare against the last committed source, not an old stable snapshot,
 * so successive point edits retain the direct change-set relationship. */
export function projectStableLayerListInput<T>(
  input: readonly T[],
  sameItem: SameItem<T>,
  previous?: StableLayerListSnapshot<T>,
  sameInput: SameInput<T> = sameLayerListInput
): StableLayerListSnapshot<T> {
  if (!previous) return { source: input, stable: input, sameItem, sameInput };
  const canUseSource = sameInput !== sameLayerListInput &&
    previous.sameInput === sameInput && previous.sameItem === sameItem;
  const comparable = canUseSource ? previous.source : previous.stable;
  return {
    source: input,
    stable: sameInput(comparable, input, sameItem) ? previous.stable : input,
    sameItem,
    sameInput
  };
}

export function sameDecorationListInput(
  previous: readonly DecorationLayer[],
  next: readonly DecorationLayer[],
  sameItem: SameItem<DecorationLayer>
): boolean {
  const changes = previous.length === next.length && decorationTransformsBetween(previous, next);
  return changes
    ? changes.every(index => previous[index] === next[index] || sameItem(previous[index], next[index]))
    : samePersistentDecorationArray(previous, next, sameItem) ?? sameLayerListInput(previous, next, sameItem);
}

/** Retain immutable snapshots when only fields irrelevant to a list consumer change. */
export function useStableLayerListInput<T>(
  input: readonly T[],
  sameItem: SameItem<T>,
  sameInput?: SameInput<T>
): readonly T[] {
  const committed = useRef<StableLayerListSnapshot<T>>();
  const snapshot = useMemo(
    () => projectStableLayerListInput(input, sameItem, committed.current, sameInput),
    [input, sameItem, sameInput]
  );
  useLayoutEffect(() => {
    committed.current = snapshot;
  }, [snapshot]);
  return snapshot.stable;
}

export function sameDecorationId(left: DecorationLayer, right: DecorationLayer): boolean {
  return left.id === right.id;
}

export function sameDecorationRow(left: DecorationLayer, right: DecorationLayer): boolean {
  return sameDecorationId(left, right) && left.assetId === right.assetId && left.visible === right.visible;
}

export function sameReferenceImageRow(left: ReferenceImageLayer, right: ReferenceImageLayer): boolean {
  return left.id === right.id && left.src === right.src && left.name === right.name && left.visible === right.visible;
}
