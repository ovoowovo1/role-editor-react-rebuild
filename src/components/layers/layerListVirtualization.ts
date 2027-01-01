import { GROUP_ROW_PREFIX, HEAD_LAYER_ID, HEAD_ROW_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import type { DecorationGroup } from '../../types/role';
import type { LayerDropIntent, LayerDropPlacement } from '../../lib/editor/editorLayerDrag';
import { directParentGroup, isGroupDescendant, membersForGroup } from '../../lib/editor/groupTree';
import type { LayerDragGroupQueries } from './layerDragGroupQueries';
import type { LayerRowModel } from './layerListModels';

export const ITEM_ROW_HEIGHT = 77;
export const GROUP_ROW_HEIGHT = 60;
export const SPACER_ROW_HEIGHT = 98;
export const VIRTUAL_DRAG_OVERSCAN_ROWS = 20;

export type VirtualLayerRow = LayerRowModel | {
  key: string;
  rowId: string;
  type: 'spacer';
  selected: false;
};

export interface VirtualRenderItem {
  row: VirtualLayerRow;
  index: number;
  top: number;
  height: number;
}

export interface DraggableTarget {
  rowId: string;
  index: number;
  center: number;
  top: number;
  bottom: number;
  row: LayerRowModel;
}

export interface VirtualGeometry {
  totalHeight: number;
  offsets: number[];
  heights: number[];
  rowIndexById: Map<string, number>;
  draggableTargets: DraggableTarget[];
}

export interface VirtualLayout extends VirtualGeometry {
  visibleItems: VirtualRenderItem[];
}

export interface LayerDragState {
  activeRowId: string;
  overRowId: string;
  mode: 'pointer' | 'keyboard';
  intent: LayerDropIntent;
  placement?: LayerDropPlacement;
  joinGroupId?: string;
  parentGroupId?: string;
  anchorGroupId?: string;
}

export class LayerNumberOutOfRangeError extends RangeError {
  constructor(readonly layerNumber: number) {
    super(`Layer number out of range: ${layerNumber}`);
  }
}

export class InvalidLayerRangeError extends Error {
  constructor(readonly rawPart: string) {
    super(`Invalid range: ${rawPart}`);
  }
}

export class InvalidLayerNumberError extends Error {
  constructor(readonly rawPart: string) {
    super(`Invalid item number: ${rawPart}`);
  }
}

export function parseLayerNumberInput(value: string, maxLayerNumber = Number.MAX_SAFE_INTEGER): number[] {
  const seen = new Set<number>();
  const result: number[] = [];
  const parts = value.split(',').map((item) => item.trim()).filter(Boolean);
  if (!parts.length) return [];

  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) throw new InvalidLayerRangeError(part);
      if (start > maxLayerNumber) throw new LayerNumberOutOfRangeError(start);
      if (end > maxLayerNumber) throw new LayerNumberOutOfRangeError(end);
      const step = start <= end ? 1 : -1;
      for (let current = start; ; current += step) {
        if (!seen.has(current)) {
          seen.add(current);
          result.push(current);
        }
        if (current === end) break;
      }
      continue;
    }

    if (!/^\d+$/.test(part)) throw new InvalidLayerNumberError(part);
    const number = Number(part);
    if (!Number.isSafeInteger(number) || number < 1) throw new InvalidLayerNumberError(part);
    if (number > maxLayerNumber) throw new LayerNumberOutOfRangeError(number);
    if (!seen.has(number)) {
      seen.add(number);
      result.push(number);
    }
  }

  return result;
}

export function layerRowHeight(row: VirtualLayerRow): number {
  if (row.type === 'group') return GROUP_ROW_HEIGHT;
  if (row.type === 'spacer') return SPACER_ROW_HEIGHT;
  return ITEM_ROW_HEIGHT;
}

export function isDraggableRow(row: VirtualLayerRow): row is LayerRowModel {
  return row.type !== 'spacer';
}

export function buildVirtualGeometry(rows: VirtualLayerRow[]): VirtualGeometry {
  const offsets: number[] = [];
  const heights: number[] = [];
  const rowIndexById = new Map<string, number>();
  const draggableTargets: DraggableTarget[] = [];
  let totalHeight = 0;

  rows.forEach((row, index) => {
    const height = layerRowHeight(row);
    const top = totalHeight;
    rowIndexById.set(row.rowId, index);
    offsets.push(top);
    heights.push(height);
    totalHeight += height;
    if (isDraggableRow(row)) {
      draggableTargets.push({
        rowId: row.rowId,
        index,
        center: top + height / 2,
        top,
        bottom: top + height,
        row
      });
    }
  });

  return { totalHeight, offsets, heights, rowIndexById, draggableTargets };
}

function firstVisibleRowIndex(
  offsets: readonly number[],
  heights: readonly number[],
  scrollTop: number
): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid] + heights[mid] < scrollTop) low = mid + 1;
    else high = mid;
  }
  return low;
}

function firstRowAfterViewport(offsets: readonly number[], viewportBottom: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid] <= viewportBottom) low = mid + 1;
    else high = mid;
  }
  return low;
}

export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
}

export function updateVirtualWindow(
  previous: VirtualWindow | undefined,
  geometry: Pick<VirtualGeometry, 'offsets' | 'heights'>,
  scrollTop: number,
  viewportHeight: number,
  overscanRows: number
): VirtualWindow {
  const viewportBottom = scrollTop + Math.max(viewportHeight, 1);
  const startIndex = Math.max(
    0,
    firstVisibleRowIndex(geometry.offsets, geometry.heights, scrollTop) - overscanRows
  );
  const endIndex = Math.min(
    geometry.offsets.length,
    firstRowAfterViewport(geometry.offsets, viewportBottom) + overscanRows
  );
  return previous?.startIndex === startIndex && previous.endIndex === endIndex
    ? previous
    : { startIndex, endIndex };
}

export function virtualItemsInWindow(
  rows: VirtualLayerRow[],
  geometry: Pick<VirtualGeometry, 'offsets' | 'heights'>,
  { startIndex, endIndex }: VirtualWindow
): VirtualRenderItem[] {
  const visibleItems: VirtualRenderItem[] = [];
  // A structural change can render once before the layout effect refreshes
  // the committed viewport window; never read past the new list in that render.
  const end = Math.min(endIndex, rows.length);
  for (let index = startIndex; index < end; index += 1) {
    visibleItems.push({
      row: rows[index],
      index,
      top: geometry.offsets[index],
      height: geometry.heights[index]
    });
  }
  return visibleItems;
}

export function virtualItemsInViewport(
  rows: VirtualLayerRow[],
  geometry: Pick<VirtualGeometry, 'offsets' | 'heights'>,
  scrollTop: number,
  viewportHeight: number,
  overscanRows: number
): VirtualRenderItem[] {
  return virtualItemsInWindow(rows, geometry, updateVirtualWindow(undefined, geometry, scrollTop, viewportHeight, overscanRows));
}

export function closestDraggableTarget(
  targets: DraggableTarget[],
  virtualY: number
): DraggableTarget | null {
  if (!targets.length) return null;

  let low = 0;
  let high = targets.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (targets[mid].center < virtualY) low = mid + 1;
    else high = mid;
  }

  const next = low < targets.length ? targets[low] : null;
  const previous = low > 0 ? targets[low - 1] : null;
  if (!previous) return next;
  if (!next) return previous;
  return Math.abs(next.center - virtualY) < Math.abs(virtualY - previous.center)
    ? next
    : previous;
}

export function layerIdFromRowId(rowId: string): string | null {
  if (rowId === HEAD_ROW_ID) return HEAD_LAYER_ID;
  if (rowId.startsWith(ITEM_ROW_PREFIX)) return rowId.slice(ITEM_ROW_PREFIX.length);
  if (rowId.startsWith(GROUP_ROW_PREFIX)) return null;
  return rowId || null;
}

export function isReferenceImageRowId(rowId: string): boolean {
  return rowId.startsWith('reference-image:');
}

export function groupIdFromRowId(rowId: string): string | null {
  return rowId.startsWith(GROUP_ROW_PREFIX) ? rowId.slice(GROUP_ROW_PREFIX.length) : null;
}

export function canJoinTargetGroup(
  activeRowId: string,
  target: DraggableTarget,
  groups: DecorationGroup[],
  queries?: LayerDragGroupQueries,
  collapsedGroupIds?: ReadonlySet<string>,
  lockedGroupIds?: ReadonlySet<string>
): boolean {
  if (isReferenceImageRowId(activeRowId)) return false;
  const row = target.row;
  if (row.type === 'reference-image' || row.type === 'spacer') return false;
  const targetGroup = row.group;
  if (!targetGroup || (row.type === 'group' && row.collapsed) || collapsedGroupIds?.has(targetGroup.id)) return false;
  if (lockedGroupIds?.has(targetGroup.id)) return false;
  if (row.type !== 'group' && !row.grouped) return false;
  const activeGroupId = groupIdFromRowId(activeRowId);
  if (activeGroupId) {
    const targetGroupId = targetGroup.id;
    return targetGroupId !== activeGroupId && !(queries
      ? queries.isDescendant(activeGroupId, targetGroupId)
      : isGroupDescendant(groups, activeGroupId, targetGroupId));
  }
  const activeLayerId = layerIdFromRowId(activeRowId);
  return Boolean(activeLayerId && !(queries
    ? queries.containsLayer(targetGroup, activeLayerId)
    : membersForGroup(targetGroup).some((member) => member.type === 'layer' && member.id === activeLayerId)));
}

export function canJoinGroupId(
  activeRowId: string,
  groupId: string,
  groups: DecorationGroup[],
  allowExistingLayer = false,
  queries?: LayerDragGroupQueries,
  collapsedGroupIds?: ReadonlySet<string>,
  lockedGroupIds?: ReadonlySet<string>
): boolean {
  const targetGroup = queries ? queries.group(groupId) : groups.find((group) => group.id === groupId);
  if (!targetGroup || collapsedGroupIds?.has(targetGroup.id) || lockedGroupIds?.has(targetGroup.id)) return false;
  const activeGroupId = groupIdFromRowId(activeRowId);
  if (activeGroupId) {
    return targetGroup.id !== activeGroupId && !(queries
      ? queries.isDescendant(activeGroupId, targetGroup.id)
      : isGroupDescendant(groups, activeGroupId, targetGroup.id));
  }
  const activeLayerId = layerIdFromRowId(activeRowId);
  return Boolean(
    activeLayerId &&
    (
      allowExistingLayer ||
      !(queries
        ? queries.containsLayer(targetGroup, activeLayerId)
        : membersForGroup(targetGroup).some((member) => member.type === 'layer' && member.id === activeLayerId))
    )
  );
}

export function dropStateForTarget(
  target: DraggableTarget,
  virtualY: number,
  mode: LayerDragState['mode'],
  canJoinGroup: boolean,
  activeRowId: string | undefined,
  groups: DecorationGroup[],
  queries?: LayerDragGroupQueries,
  collapsedGroupIds?: ReadonlySet<string>,
  lockedGroupIds?: ReadonlySet<string>
): Pick<LayerDragState, 'overRowId' | 'intent' | 'placement' | 'joinGroupId' | 'parentGroupId' | 'anchorGroupId'> {
  if (target.row.type === 'reference-image' || target.row.type === 'spacer') {
    const yInRow = virtualY - target.top;
    const height = Math.max(1, target.bottom - target.top);
    return {
      overRowId: target.rowId,
      intent: 'sort',
      placement: yInRow < height / 2 ? 'before' : 'after'
    };
  }
  const rowGroup = target.row.group;
  if (activeRowId && isReferenceImageRowId(activeRowId) && mode === 'pointer' && rowGroup) {
    const yInRow = virtualY - target.top;
    const height = Math.max(1, target.bottom - target.top);
    return {
      overRowId: target.rowId,
      intent: 'sort',
      placement: yInRow < height / 2 ? 'before' : 'after'
    };
  }
  if (mode === 'pointer' && rowGroup) {
    const yInRow = virtualY - target.top;
    const height = Math.max(1, target.bottom - target.top);
    if (target.row.type === 'group' && target.row.grouped && activeRowId) {
      const placement = yInRow < height * 0.25 ? 'before' : yInRow > height * 0.75 ? 'after' : undefined;
      const parent = placement && (queries
        ? queries.parentGroup(rowGroup.id)
        : directParentGroup(groups, { type: 'group', id: rowGroup.id }));
      if (parent && canJoinGroupId(activeRowId, parent.id, groups, true, queries, collapsedGroupIds, lockedGroupIds)) {
        return {
          overRowId: target.rowId,
          intent: 'join-group',
          placement,
          joinGroupId: parent.id,
          parentGroupId: parent.id,
          anchorGroupId: target.row.group.id
        };
      }
    }
    if (target.row.type === 'group' && canJoinGroup && yInRow >= height * 0.25 && yInRow <= height * 0.75) {
      return {
        overRowId: target.rowId,
        intent: 'join-group',
        joinGroupId: rowGroup.id
      };
    }
    if (target.row.type !== 'group' && target.row.grouped && canJoinGroup) {
      return {
        overRowId: target.rowId,
        intent: 'join-group',
        placement: yInRow < height / 2 ? 'before' : 'after',
        joinGroupId: rowGroup.id
      };
    }
    return {
      overRowId: target.rowId,
      intent: 'sort',
      placement: yInRow < height / 2 ? 'before' : 'after'
    };
  }

  if (mode === 'pointer' && activeRowId && isReferenceImageRowId(activeRowId)) {
    const yInRow = virtualY - target.top;
    const height = Math.max(1, target.bottom - target.top);
    return {
      overRowId: target.rowId,
      intent: 'sort',
      placement: yInRow < height / 2 ? 'before' : 'after'
    };
  }

  return {
    overRowId: target.rowId,
    intent: 'sort'
  };
}

export function nextDraggableRowId(rows: VirtualLayerRow[], startIndex: number, direction: 1 | -1): string | null {
  for (let index = startIndex + direction; index >= 0 && index < rows.length; index += direction) {
    const row = rows[index];
    if (isDraggableRow(row)) return row.rowId;
  }
  return null;
}

