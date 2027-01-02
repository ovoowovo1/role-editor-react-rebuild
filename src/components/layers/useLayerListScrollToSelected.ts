import { type RefObject, useCallback, useLayoutEffect, useRef } from 'react';
import { REFERENCE_IMAGE_LAYER_PREFIX } from '../../types/referenceImage';
import type { DecorationGroup, DecorationLayer } from '../../types/role';
import { collapsedAncestorGroupIdsForLayer, orderedSelectionTargetsForScroll } from './layerListModels';

export function useLayerListScrollToSelected({
  scrollRef,
  decorations,
  roleLayerOrder,
  groups,
  collapsedGroupIds,
  selectedIds,
  selectedReferenceImageId,
  rowIndexById,
  offsets,
  heights,
  totalHeight,
  updateWindow,
  onToggleGroupCollapsed
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  decorations: readonly DecorationLayer[];
  roleLayerOrder: readonly string[];
  groups: DecorationGroup[];
  collapsedGroupIds: ReadonlySet<string>;
  selectedIds: string[];
  selectedReferenceImageId: string | null;
  rowIndexById: ReadonlyMap<string, number>;
  offsets: readonly number[];
  heights: readonly number[];
  totalHeight: number;
  updateWindow(scrollTop: number, viewportHeight: number): void;
  onToggleGroupCollapsed(groupId: string): void;
}): () => void {
  const cycleCursorRef = useRef<{ key: string; nextIndex: number }>({ key: '', nextIndex: 0 });
  const pendingScrollRowIdRef = useRef<string | null>(null);

  const scrollRowToCenter = useCallback(
    (rowId: string): boolean => {
      const scrollEl = scrollRef.current;
      const rowIndex = rowIndexById.get(rowId);
      if (!scrollEl || rowIndex === undefined) return false;
      const rowTop = offsets[rowIndex] ?? 0;
      const rowHeight = heights[rowIndex] ?? 0;
      const viewportHeight = scrollEl.clientHeight;
      const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
      const centeredTop = rowTop - Math.max(0, (viewportHeight - rowHeight) / 2);
      const nextScrollTop = Math.min(maxScrollTop, Math.max(0, centeredTop));
      scrollEl.scrollTop = nextScrollTop;
      updateWindow(nextScrollTop, viewportHeight);
      return true;
    },
    [heights, offsets, rowIndexById, scrollRef, totalHeight, updateWindow]
  );

  useLayoutEffect(() => {
    const pendingRowId = pendingScrollRowIdRef.current;
    if (!pendingRowId) return;
    if (scrollRowToCenter(pendingRowId) || !rowIndexById.has(pendingRowId)) {
      pendingScrollRowIdRef.current = null;
    }
  }, [rowIndexById, scrollRowToCenter]);

  return useCallback(() => {
    const targets = orderedSelectionTargetsForScroll({
      decorations,
      roleLayerOrder,
      selectedIds,
      selectedReferenceImageId
    });
    if (!targets.length) return;

    const key = targets.map(entry => entry.targetId).join('\0');
    const index = cycleCursorRef.current.key === key ? cycleCursorRef.current.nextIndex : 0;
    const target = targets[index];
    cycleCursorRef.current = {
      key,
      nextIndex: (index + 1) % targets.length
    };

    const collapsedIds = target.targetId.startsWith(REFERENCE_IMAGE_LAYER_PREFIX)
      ? []
      : collapsedAncestorGroupIdsForLayer(groups, target.targetId, collapsedGroupIds);

    if (collapsedIds.length > 0) {
      pendingScrollRowIdRef.current = target.rowId;
      for (const groupId of collapsedIds) {
        onToggleGroupCollapsed(groupId);
      }
      return;
    }

    pendingScrollRowIdRef.current = null;
    scrollRowToCenter(target.rowId);
  }, [collapsedGroupIds, decorations, groups, onToggleGroupCollapsed, roleLayerOrder, scrollRowToCenter, selectedIds, selectedReferenceImageId]);
}
