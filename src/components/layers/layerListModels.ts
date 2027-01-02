import { GROUP_ROW_PREFIX, HEAD_LAYER_ID, HEAD_ROW_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import { createGroupTreeIndex, directParentGroup } from '../../lib/editor/groupTree';
import { normalizeLayerOrder, syncDecorationsWithLayerOrder } from '../../lib/editor/layerOrdering';
import { type ReferenceImageLayer, referenceImageLayerToken } from '../../types/referenceImage';
import type { DecorationGroup, DecorationLayer } from '../../types/role';
import { createAdaptiveGroupParentLookup } from './layerDragGroupQueries';

interface LayerRowBase {
  key: string;
  rowId: string;
  depth: number;
  selected: boolean;
}

export interface LayerItemRowModel extends LayerRowBase {
  type: 'item';
  deco: Pick<DecorationLayer, 'id' | 'assetId' | 'visible'>;
  index: number;
  grouped: boolean;
  group?: DecorationGroup;
}

export interface LayerHeadRowModel extends LayerRowBase {
  type: 'head';
  index: number;
  grouped: boolean;
  group?: DecorationGroup;
}

export interface LayerGroupRowModel extends LayerRowBase {
  type: 'group';
  group: DecorationGroup;
  grouped: boolean;
  collapsed: boolean;
  itemCount: number;
  descendantIds: readonly string[];
}

export interface LayerReferenceImageRowModel extends LayerRowBase {
  type: 'reference-image';
  referenceImage: Pick<ReferenceImageLayer, 'id' | 'src' | 'name' | 'visible'>;
  grouped?: false;
}

export interface LayerSpacerRowModel extends LayerRowBase {
  type: 'spacer';
  grouped?: false;
}

export type LayerRowModel = LayerItemRowModel | LayerHeadRowModel | LayerGroupRowModel | LayerReferenceImageRowModel | LayerSpacerRowModel;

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

function itemOrHeadRow(deco: DecorationLayer | undefined, index: number, group?: DecorationGroup, depth = 0): LayerRowModel {
  const grouped = group !== undefined;
  const suffix = grouped ? 'grouped' : 'free';
  return deco
    ? {
        key: `${deco.id}-${suffix}`,
        rowId: itemRowId(deco.id),
        type: 'item',
        deco,
        index,
        grouped,
        group,
        depth,
        selected: false
      }
    : {
        key: `${HEAD_ROW_ID}-${suffix}`,
        rowId: HEAD_ROW_ID,
        type: 'head',
        index,
        grouped,
        group,
        depth,
        selected: false
      };
}

export interface LayerRowInput {
  decorations: readonly DecorationLayer[];
  groups: DecorationGroup[];
  roleLayerOrder?: readonly string[];
  collapsedGroupIds?: ReadonlySet<string>;
}

export function buildLayerRowModels({ decorations, groups, roleLayerOrder, collapsedGroupIds = EMPTY_COLLAPSED_GROUP_IDS }: LayerRowInput): LayerRowModel[] {
  const normalizedOrder = normalizeLayerOrder(roleLayerOrder, decorations);
  const ordered = syncDecorationsWithLayerOrder(decorations, normalizedOrder);
  let cursor = 0;
  if (groups.length === 0) {
    return normalizedOrder.map((id, index) => itemOrHeadRow(id === HEAD_LAYER_ID ? undefined : ordered[cursor++], index));
  }

  const virtualLayerById = new Map<string, DecorationLayer | undefined>();
  const virtualLayerIndexById = new Map<string, number>();
  normalizedOrder.forEach((id, index) => {
    virtualLayerById.set(id, id === HEAD_LAYER_ID ? undefined : ordered[cursor++]);
    virtualLayerIndexById.set(id, index);
  });

  const groupTree = createGroupTreeIndex(groups);
  const groupById = groupTree.byId;
  const directGroupByLayerId = new Map<string, DecorationGroup>();
  groups.forEach(group => {
    groupTree.members(group).forEach(member => {
      if (member.type === 'layer') directGroupByLayerId.set(member.id, group);
    });
  });
  const topLevelGroups = groupTree.topLevelGroupIds;
  const rootGroupByLayerId = new Map<string, DecorationGroup>();
  groups.forEach(group => {
    if (!topLevelGroups.has(group.id)) return;
    groupTree.descendantLayerIds(group.id).forEach(id => {
      rootGroupByLayerId.set(id, group);
    });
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

  const pushLayer = (deco: DecorationLayer | undefined, group?: DecorationGroup, depth = 0) => {
    models.push(itemOrHeadRow(deco, layerIndex++, group, depth));
  };

  type GroupFrame = {
    group: DecorationGroup;
    depth: number;
    members: Array<{ member: ReturnType<typeof groupTree.members>[number]; firstIndex: number }>;
    next: number;
  };
  const groupStack: GroupFrame[] = [];
  const enterGroup = (group: DecorationGroup, depth: number) => {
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
    if (isCollapsed) {
      for (const id of descendants) {
        if (virtualLayerById.has(id)) layerIndex += 1;
      }
      return;
    }
    // Rank once per member, preserving the original stable member order.
    const members = groupTree
      .members(group)
      .map(member => ({
        member,
        firstIndex: member.type === 'layer' ? (virtualLayerIndexById.get(member.id) ?? Number.MAX_SAFE_INTEGER) : firstLayerIndexForGroup(member.id)
      }))
      .sort((left, right) => left.firstIndex - right.firstIndex);
    groupStack.push({ group, depth, members, next: 0 });
  };
  const pushGroup = (group: DecorationGroup, depth: number) => {
    enterGroup(group, depth);
    // One frame per expanded group, not per layer; keep the original DFS
    // row order while avoiding recursive calls for arbitrary nesting.
    while (groupStack.length) {
      const frame = groupStack[groupStack.length - 1];
      if (frame.next >= frame.members.length) {
        groupStack.pop();
        continue;
      }
      const { member } = frame.members[frame.next++];
      if (member.type === 'group') {
        const child = groupById.get(member.id);
        if (child) enterGroup(child, frame.depth + 1);
      } else if (virtualLayerById.has(member.id)) {
        pushLayer(virtualLayerById.get(member.id), frame.group, frame.depth + 1);
      }
    }
  };

  cursor = 0;
  normalizedOrder.forEach(id => {
    const deco = id === HEAD_LAYER_ID ? undefined : ordered[cursor++];
    const group = directGroupByLayerId.get(id);
    if (!group) {
      const topGroup = rootGroupByLayerId.get(id);
      if (topGroup) {
        pushGroup(topGroup, 0);
      } else {
        pushLayer(deco);
      }
      return;
    }

    const rootGroup = topLevelGroups.has(group.id) ? group : rootGroupByLayerId.get(id);
    if (rootGroup) pushGroup(rootGroup, 0);
  });

  return models;
}

const MIN_SPARSE_LAYER_COUNT = 256;
const MAX_SPARSE_LAYER_CHANGES = 64;

export interface LayerRowSnapshot {
  input: LayerRowInput;
  rows: LayerRowModel[];
}

/** Keep row structure when a bounded set of layer fields changes in place. */
export function projectLayerRows(input: LayerRowInput, previous?: LayerRowSnapshot): LayerRowSnapshot {
  const rebuild = () => ({ input, rows: buildLayerRowModels(input) });
  if (!previous || input.decorations.length < MIN_SPARSE_LAYER_COUNT) return rebuild();
  const old = previous.input;
  if (
    input.groups !== old.groups ||
    input.roleLayerOrder !== old.roleLayerOrder ||
    input.collapsedGroupIds !== old.collapsedGroupIds ||
    input.decorations.length !== old.decorations.length
  )
    return rebuild();

  const changes = new Map<string, DecorationLayer>();
  for (let i = 0; i < input.decorations.length; i++) {
    const next = input.decorations[i];
    if (next === old.decorations[i]) continue;
    if (next.id !== old.decorations[i].id || changes.has(next.id) || changes.size === MAX_SPARSE_LAYER_CHANGES) return rebuild();
    changes.set(next.id, next);
  }
  if (!changes.size) return { input, rows: previous.rows };

  // A changed ID could also exist at an unchanged index in an imported list.
  // The full builder handles duplicate IDs; don't change its resolution rules.
  for (let i = 0; i < input.decorations.length; i++) {
    const next = input.decorations[i];
    if (next === old.decorations[i] && changes.has(next.id)) return rebuild();
  }

  let rows = previous.rows;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.type !== 'item') continue;
    const next = changes.get(row.deco.id);
    if (next === undefined) continue;
    if (rows === previous.rows) rows = rows.slice();
    rows[i] = { ...row, deco: next };
  }
  return { input, rows };
}

export function createLayerSelectionState(selectedIds: readonly string[]): LayerSelectionState {
  return {
    selectedIds: new Set(selectedIds)
  };
}

export function applyLayerSelection(row: LayerRowModel, selection: LayerSelectionState): LayerRowModel {
  let selected = false;
  if (row.type === 'group') {
    const descendantIds = row.descendantIds ?? [];
    selected = descendantIds.length > 0 && descendantIds.every(id => selection.selectedIds.has(id));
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
  const imageByToken = new Map(referenceImages.map(image => [referenceImageLayerToken(image.id), image]));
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
  roleRows.forEach(row => {
    if (row.type !== 'group' || row.grouped || !row.group) return;
    const range = groupRanges.get(row.group.id);
    if (!range) return;
    for (const id of row.descendantIds ?? []) rootRangeByToken.set(id, range);
  });
  const canonicalOrder = layerOrder.length
    ? layerOrder
    : [
        ...roleRows.flatMap(row => (row.type === 'head' ? [HEAD_LAYER_ID] : row.type === 'item' && row.deco?.id ? [row.deco.id] : [])).reverse(),
        ...referenceImages.map(image => referenceImageLayerToken(image.id))
      ];

  // Traverse in both directions once instead of scanning left and right for
  // every image (quadratic for long runs of adjacent reference images).
  // Collapsed descendants have no visible item row, but still anchor images
  // to their root group boundary. Expanding a group must not move an image
  // across that boundary.
  const hasRoleAnchor = (token: string) => roleRowsByToken.has(token) || rootRangeByToken.has(token);
  const nextRoleTokenByImageIndex = new Map<number, string>();
  let nextToken: string | undefined;
  for (let index = 0; index < canonicalOrder.length; index += 1) {
    const token = canonicalOrder[index];
    if (imageByToken.has(token) && nextToken !== undefined) {
      nextRoleTokenByImageIndex.set(index, nextToken);
    }
    if (hasRoleAnchor(token)) nextToken = token;
  }

  const insertionBuckets = new Map<number, LayerRowModel[]>();
  let lastRoleToken: string | undefined;
  for (let index = canonicalOrder.length - 1; index >= 0; index -= 1) {
    const token = canonicalOrder[index];
    const previousToken = lastRoleToken;
    if (hasRoleAnchor(token)) lastRoleToken = token;
    const image = imageByToken.get(token);
    if (!image) continue;
    let insertionIndex = roleRows.length;
    const nextToken = nextRoleTokenByImageIndex.get(index);
    const previousRoleIndex = previousToken === undefined ? -1 : (roleRowsByToken.get(previousToken) ?? -1);
    const nextRoleIndex = nextToken === undefined ? -1 : (roleRowsByToken.get(nextToken) ?? -1);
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
  if (!collapsedGroupIds.size) return [];
  const collapsedIds: string[] = [];
  const seen = new Set<string>();
  const parentOfGroup = createAdaptiveGroupParentLookup(groups);
  let parent = directParentGroup(groups, { type: 'layer', id: layerId });
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id);
    if (collapsedGroupIds.has(parent.id)) collapsedIds.push(parent.id);
    parent = parentOfGroup(parent.id);
  }
  return collapsedIds;
}
