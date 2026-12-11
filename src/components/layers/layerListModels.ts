import { GROUP_ROW_PREFIX, HEAD_LAYER_ID, HEAD_ROW_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer } from '../../types/role';
import { referenceImageLayerToken, type ReferenceImageLayer } from '../../types/referenceImage';
import { createGroupTreeIndex, directParentGroup } from '../../lib/editor/groupTree';
import { normalizeLayerOrder } from '../../lib/editor/layerOrdering';

interface VirtualLayerModel {
  id: string;
  rowId: string;
  type: 'item' | 'head';
  deco?: Pick<DecorationLayer, 'id' | 'assetId' | 'visible'>;
}

export interface LayerRowModel {
  key: string;
  rowId: string;
  type: 'item' | 'group' | 'head' | 'reference-image' | 'spacer';
  deco?: Pick<DecorationLayer, 'id' | 'assetId' | 'visible'>;
  group?: DecorationGroup;
  index?: number;
  grouped?: boolean;
  depth: number;
  selected: boolean;
  collapsed?: boolean;
  itemCount?: number;
  descendantIds?: readonly string[];
  referenceImage?: Pick<ReferenceImageLayer, 'id' | 'src' | 'name' | 'visible'>;
}

export interface LayerSelectionState {
  selectedIds: ReadonlySet<string>;
}

function groupRowId(groupId: string): string {
  return `${GROUP_ROW_PREFIX}${groupId}`;
}

function itemRowId(itemId: string): string {
  return `${ITEM_ROW_PREFIX}${itemId}`;
}

const EMPTY_COLLAPSED_GROUP_IDS: ReadonlySet<string> = new Set();

export function buildLayerRowModels({
  decorations,
  groups,
  roleLayerOrder,
  collapsedGroupIds = EMPTY_COLLAPSED_GROUP_IDS
}: {
  decorations: readonly DecorationLayer[];
  groups: DecorationGroup[];
  roleLayerOrder?: readonly string[];
  collapsedGroupIds?: ReadonlySet<string>;
}): LayerRowModel[] {
  const normalizedOrder = normalizeLayerOrder(roleLayerOrder, decorations);
  const decosById = new Map<string, DecorationLayer[]>();
  for (let index = 0; index < decorations.length; index += 1) {
    const deco = decorations[index];
    const bucket = decosById.get(deco.id);
    if (bucket) bucket.push(deco);
    else decosById.set(deco.id, [deco]);
  }

  const virtualLayers: VirtualLayerModel[] = [];
  for (let index = 0; index < normalizedOrder.length; index += 1) {
    const id = normalizedOrder[index];
    if (id === HEAD_LAYER_ID) {
      virtualLayers.push({ id: HEAD_LAYER_ID, rowId: HEAD_ROW_ID, type: 'head' });
      continue;
    }
    const deco = decosById.get(id)?.shift();
    if (deco) {
      virtualLayers.push({ id: deco.id, rowId: itemRowId(deco.id), type: 'item', deco });
    }
  }

  const groupTree = createGroupTreeIndex(groups);
  const groupById = groupTree.byId;
  const directGroupByLayerId = new Map<string, DecorationGroup>();
  groups.forEach((group) => {
    groupTree.members(group).forEach((member) => {
      if (member.type === 'layer') directGroupByLayerId.set(member.id, group);
    });
  });
  const virtualLayerById = new Map(virtualLayers.map((layer) => [layer.id, layer]));
  const virtualLayerIndexById = new Map(virtualLayers.map((layer, index) => [layer.id, index]));
  const topLevelGroups = groupTree.topLevelGroupIds;
  const rootGroupByLayerId = new Map<string, DecorationGroup>();
  groups.forEach((group) => {
    if (!topLevelGroups.has(group.id)) return;
    groupTree.descendantLayerIds(group.id).forEach((id) => rootGroupByLayerId.set(id, group));
  });
  const firstLayerIndexByGroupId = new Map<string, number>();
  const firstLayerIndexForGroup = (groupId: string): number => {
    const cached = firstLayerIndexByGroupId.get(groupId);
    if (cached != null) return cached;
    let firstIndex = Number.MAX_SAFE_INTEGER;
    for (const id of groupTree.descendantLayerIds(groupId)) {
      firstIndex = Math.min(firstIndex, virtualLayerIndexById.get(id) ?? Number.MAX_SAFE_INTEGER);
    }
    firstLayerIndexByGroupId.set(groupId, firstIndex);
    return firstIndex;
  };

  const models: LayerRowModel[] = [];
  const renderedGroupIds = new Set<string>();
  let layerIndex = 0;

  const pushLayer = (layer: VirtualLayerModel, grouped = false, group?: DecorationGroup, depth = 0) => {
    if (layer.type === 'head') {
      models.push({
        key: `${HEAD_ROW_ID}-${grouped ? 'grouped' : 'free'}`,
        rowId: HEAD_ROW_ID,
        type: 'head',
        index: layerIndex++,
        grouped,
        group,
        depth,
        selected: false
      });
    } else if (layer.deco) {
      models.push({
        key: `${layer.deco.id}-${grouped ? 'grouped' : 'free'}`,
        rowId: itemRowId(layer.deco.id),
        type: 'item',
        deco: layer.deco,
        index: layerIndex++,
        grouped,
        group,
        depth,
        selected: false
      });
    }
  };

  const pushGroup = (group: DecorationGroup, depth: number) => {
    if (renderedGroupIds.has(group.id)) return;
    renderedGroupIds.add(group.id);
    const descendants = groupTree.descendantLayerIds(group.id);
    const isCollapsed = collapsedGroupIds.has(group.id);
    models.push({
      key: group.id,
      rowId: groupRowId(group.id),
      type: 'group',
      group,
      grouped: depth > 0,
      depth,
      selected: false,
      collapsed: isCollapsed,
      itemCount: descendants.length,
      descendantIds: descendants
    });

    if (isCollapsed) return;
    const orderedMembers = groupTree.members(group)
      .map((member, index) => ({ member, index }))
      .sort((left, right) => {
        const firstIndex = (entry: typeof left): number => {
          if (entry.member.type === 'layer') return virtualLayerIndexById.get(entry.member.id) ?? Number.MAX_SAFE_INTEGER;
          return firstLayerIndexForGroup(entry.member.id);
        };
        const diff = firstIndex(left) - firstIndex(right);
        return diff || left.index - right.index;
      })
      .map((entry) => entry.member);

    orderedMembers.forEach((member) => {
      if (member.type === 'group') {
        const child = groupById.get(member.id);
        if (child) pushGroup(child, depth + 1);
        return;
      }
      const layer = virtualLayerById.get(member.id);
      if (layer) pushLayer(layer, true, group, depth + 1);
    });
  };

  virtualLayers.forEach((layer) => {
    const group = directGroupByLayerId.get(layer.id);
    if (!group) {
      const topGroup = rootGroupByLayerId.get(layer.id);
      if (topGroup) {
        pushGroup(topGroup, 0);
      } else {
        pushLayer(layer, false, undefined, 0);
      }
      return;
    }

    const rootGroup = topLevelGroups.has(group.id)
      ? group
      : rootGroupByLayerId.get(layer.id);
    if (rootGroup) pushGroup(rootGroup, 0);
  });

  return models;
}

export function createLayerSelectionState(selectedIds: readonly string[]): LayerSelectionState {
  return {
    selectedIds: new Set(selectedIds)
  };
}

export function applyLayerSelection(
  row: LayerRowModel,
  selection: LayerSelectionState
): LayerRowModel {
  let selected = false;
  if (row.type === 'group') {
    const descendantIds = row.descendantIds ?? [];
    selected = descendantIds.length > 0 && descendantIds.every((id) => selection.selectedIds.has(id));
  } else if (row.type === 'head') {
    selected = selection.selectedIds.has(HEAD_LAYER_ID);
  } else if (row.type === 'item' && row.deco) {
    selected = selection.selectedIds.has(row.deco.id);
  } else if (row.type === 'reference-image') {
    return row;
  }

  return row.selected === selected ? row : { ...row, selected };
}

/**
 * Inserts session-only image rows into the visual (top-to-bottom) layer list.
 * `layerOrder` is canonical bottom-to-top, so the order is reversed for rows.
 * Images that fall inside a collapsed or expanded group are clamped to the
 * outside edge of that group; they never become group members.
 */
export function mergeReferenceImageRows(
  roleRows: LayerRowModel[],
  referenceImages: readonly ReferenceImageLayer[],
  layerOrder: readonly string[]
): LayerRowModel[] {
  if (!referenceImages.length) return roleRows;
  const imageByToken = new Map(referenceImages.map((image) => [referenceImageLayerToken(image.id), image]));
  const roleRowsByToken = new Map<string, number>();
  roleRows.forEach((row, index) => {
    if (row.type === 'head') roleRowsByToken.set(HEAD_LAYER_ID, index);
    else if (row.type === 'item' && row.deco) roleRowsByToken.set(row.deco.id, index);
  });
  const groupRanges = new Map<string, { start: number; end: number }>();
  roleRows.forEach((row, index) => {
    if (row.type !== 'group' || row.grouped) return;
    let end = index;
    while (end + 1 < roleRows.length && roleRows[end + 1].grouped) end += 1;
    if (row.group) groupRanges.set(row.group.id, { start: index, end });
  });
  const rootRangeByToken = new Map<string, { start: number; end: number }>();
  roleRows.forEach((row) => {
    if (row.type !== 'group' || row.grouped || !row.group) return;
    const range = groupRanges.get(row.group.id);
    if (!range) return;
    for (const id of row.descendantIds ?? []) rootRangeByToken.set(id, range);
  });
  const canonicalOrder = layerOrder.length
    ? layerOrder
    : [
      ...roleRows.flatMap((row) => row.type === 'head'
        ? [HEAD_LAYER_ID]
        : row.type === 'item' && row.deco?.id ? [row.deco.id] : []).reverse(),
      ...referenceImages.map((image) => referenceImageLayerToken(image.id))
    ];

  // Traverse in both directions once instead of scanning left and right for
  // every image (quadratic for long runs of adjacent reference images).
  const nextRoleTokenByImageIndex = new Map<number, string>();
  let nextToken: string | undefined;
  for (let index = 0; index < canonicalOrder.length; index += 1) {
    const token = canonicalOrder[index];
    if (imageByToken.has(token) && nextToken !== undefined) {
      nextRoleTokenByImageIndex.set(index, nextToken);
    }
    if (roleRowsByToken.has(token)) nextToken = token;
  }

  const insertionBuckets = new Map<number, LayerRowModel[]>();
  let lastRoleToken: string | undefined;
  for (let index = canonicalOrder.length - 1; index >= 0; index -= 1) {
    const token = canonicalOrder[index];
    const previousToken = lastRoleToken;
    if (roleRowsByToken.has(token)) lastRoleToken = token;
    const image = imageByToken.get(token);
    if (!image) continue;
    let insertionIndex = roleRows.length;
    const nextToken = nextRoleTokenByImageIndex.get(index);
    const previousRoleIndex = previousToken === undefined ? -1 : roleRowsByToken.get(previousToken)!;
    const nextRoleIndex = nextToken === undefined ? -1 : roleRowsByToken.get(nextToken)!;
    const previousRange = previousToken ? rootRangeByToken.get(previousToken) : undefined;
    const nextRange = nextToken ? rootRangeByToken.get(nextToken) : undefined;
    if (previousRange && (!nextRange || nextRange !== previousRange)) {
      insertionIndex = previousRange.end + 1;
    } else if (nextRange) {
      insertionIndex = nextRange.start;
    } else if (previousRoleIndex >= 0) {
      insertionIndex = previousRoleIndex + 1;
    } else if (nextRoleIndex >= 0) {
      insertionIndex = nextRoleIndex;
    }
    const row: LayerRowModel = {
      key: `reference-image:${image.id}`,
      rowId: `reference-image:${image.id}`,
      type: 'reference-image',
      referenceImage: image,
      depth: 0,
      selected: false
    };
    const bucket = insertionBuckets.get(insertionIndex) ?? [];
    bucket.push(row);
    insertionBuckets.set(insertionIndex, bucket);
  }
  const result: LayerRowModel[] = [];
  for (let index = 0; index <= roleRows.length; index += 1) {
    const bucket = insertionBuckets.get(index);
    if (bucket) for (const row of bucket) result.push(row);
    if (index < roleRows.length) result.push(roleRows[index]);
  }
  return result;
}

export interface ScrollTargetEntry {
  targetId: string;
  rowId: string;
}

/**
 * Returns selected targets ordered top-to-bottom as they appear in the layer
 * list, including items inside collapsed groups so F-key cycling can expand
 * and scroll to them.
 */
export function orderedSelectionTargetsForScroll({
  decorations,
  roleLayerOrder,
  selectedIds,
  selectedReferenceImageId
}: {
  decorations: readonly Pick<DecorationLayer, 'id'>[];
  roleLayerOrder?: readonly string[];
  selectedIds: readonly string[];
  selectedReferenceImageId?: string | null;
}): ScrollTargetEntry[] {
  if (selectedReferenceImageId) {
    const token = referenceImageLayerToken(selectedReferenceImageId);
    return [{ targetId: token, rowId: token }];
  }
  if (!selectedIds.length) return [];

  const selectedSet = new Set(selectedIds);
  const normalizedOrder = normalizeLayerOrder(roleLayerOrder, decorations);
  const targets: ScrollTargetEntry[] = [];

  for (let i = 0; i < normalizedOrder.length; i += 1) {
    const id = normalizedOrder[i];
    if (!selectedSet.has(id)) continue;
    if (id === HEAD_LAYER_ID) {
      targets.push({ targetId: HEAD_LAYER_ID, rowId: HEAD_ROW_ID });
    } else {
      targets.push({ targetId: id, rowId: itemRowId(id) });
    }
  }

  return targets;
}

/**
 * Returns collapsed ancestor group IDs for a decoration or head layer so the
 * layer list can expand them before scrolling to the item.
 */
export function collapsedAncestorGroupIdsForLayer(
  groups: DecorationGroup[],
  layerId: string,
  collapsedGroupIds: ReadonlySet<string> = EMPTY_COLLAPSED_GROUP_IDS
): string[] {
  const collapsedIds: string[] = [];
  const seen = new Set<string>();
  let parent = directParentGroup(groups, { type: 'layer', id: layerId });
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id);
    if (collapsedGroupIds.has(parent.id)) collapsedIds.push(parent.id);
    parent = directParentGroup(groups, { type: 'group', id: parent.id });
  }
  return collapsedIds;
}
