import { round } from '../math';
import { cachedLayerIndex, editDecorations, layerIndex } from './decorationEdits';
import type { DecorationGroup, DecorationLayer, RoleDocument, TransformValues } from '../../types/role';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { normalizeLayerOrder } from './layerOrdering';
import { createGroupTreeIndex, membersForGroup, type GroupTreeIndex } from './groupTree';
import type {
  DecorationTransformTarget,
  RoleHistoryEntry
} from './editorHistoryTypes';

export type { DecorationTransformTarget, RoleHistoryEntry, LocalHistoryEntry } from './editorHistoryTypes';
export { HISTORY_LIMIT } from './editorHistoryTypes';
export function roundPosition(value: number): number {
  return round(value, 2);
}

export function transformValuesFromSingleDeco(deco: DecorationLayer): TransformValues {
  return {
    rotate: round(deco.rotation, 3),
    scale: round(Math.abs(deco.scaleX), 3),
    ratio: round(Math.abs(deco.scaleY / (deco.scaleX || 1)), 3),
    posX: round(deco.x, 2),
    posY: round(deco.y, 2)
  };
}

export function cloneHistoryEntry(entry: RoleHistoryEntry): RoleHistoryEntry {
  // Patches own immutable scalar/typed-array data. Selection arrays are
  // treated as immutable by the selection hook and can be shared between
  // entries; the old full RoleDocument is intentionally not copied.
  if (entry.selectionIds === undefined && entry.inverseSelectionIds === undefined) {
    return {
      kind: 'patch',
      patch: entry.patch
    };
  }
  return {
    kind: 'patch',
    patch: entry.patch,
    selectionIds: entry.selectionIds,
    inverseSelectionIds: entry.inverseSelectionIds
  };
}

export function applyTranslateDelta(role: RoleDocument, ids: string[], dx: number, dy: number): RoleDocument {
  const movingIds = new Set(ids.filter((id) => id !== HEAD_LAYER_ID));
  if (!movingIds.size || (Math.abs(dx) <= Number.EPSILON && Math.abs(dy) <= Number.EPSILON)) return role;

  return editDecorations(role, movingIds, item => ({
    ...item,
    x: roundPosition(item.x + dx),
    y: roundPosition(item.y + dy)
  }));
}

export function captureDecorationTransforms(role: RoleDocument, selectionIds: string[]): DecorationTransformTarget[] {
  const selected = new Set(selectionIds.filter((id) => id && id !== HEAD_LAYER_ID));
  if (!selected.size) return [];

  const index = layerIndex(role.decorations);
  const positions: number[] = [];
  for (const id of selected) {
    const position = index.get(id);
    if (position !== undefined) positions.push(position);
  }
  positions.sort((a, b) => a - b);
  return positions.map(position => {
    const item = role.decorations[position];
    return {
      id: item.id,
      x: item.x,
      y: item.y,
      scaleX: item.scaleX,
      scaleY: item.scaleY,
      rotation: item.rotation
    };
  });
}

export function applyDecorationTransformTarget(role: RoleDocument, target: DecorationTransformTarget[]): RoleDocument {
  if (!target.length) return role;
  const targetById = new Map(target.map((item) => [item.id, item]));
  return editDecorations(role, targetById.keys(), item => {
    const next = targetById.get(item.id);
    if (!next) return item;
    if (
      item.x === next.x &&
      item.y === next.y &&
      item.scaleX === next.scaleX &&
      item.scaleY === next.scaleY &&
      item.rotation === next.rotation
    ) {
      return item;
    }
    return { ...item, x: next.x, y: next.y, scaleX: next.scaleX, scaleY: next.scaleY, rotation: next.rotation };
  });
}

export function sameTransformTarget(a: DecorationTransformTarget[], b: DecorationTransformTarget[]): boolean {
  if (a.length !== b.length) return false;
  const bById = new Map(b.map((item) => [item.id, item]));
  for (const item of a) {
    const other = bById.get(item.id);
    if (!other) return false;
    if (item.x !== other.x || item.y !== other.y || item.scaleX !== other.scaleX || item.scaleY !== other.scaleY || item.rotation !== other.rotation) {
      return false;
    }
  }
  return true;
}

export function removeSelectedDecos(role: RoleDocument, selectedIds: string[]): RoleDocument | null {
  const selected = new Set(selectedIds);
  selected.delete(HEAD_LAYER_ID);
  if (!selected.size) return null;

  const decorations = role.decorations.filter((deco) => !selected.has(deco.id));
  if (decorations.length === role.decorations.length) return null;
  const layerOrder = normalizeLayerOrder(role.layerOrder, role.decorations).filter(
    (id) => id === HEAD_LAYER_ID || !selected.has(id)
  );

  const previousGroups = role.groups ?? [];
  // Retain the empty group list so the CRDT writer can use its existing simple delete path.
  const groups: DecorationGroup[] = previousGroups.length === 0 && Array.isArray(role.layerOrder) ? previousGroups : [];
  if (previousGroups.length) {
    const validIds = new Set(decorations.map((deco) => deco.id));
    validIds.add(HEAD_LAYER_ID);
    let tree: GroupTreeIndex | undefined;
    for (const group of previousGroups) {
      const members: NonNullable<DecorationGroup['members']> = [];
      let itemCount = 0;
      for (const member of membersForGroup(group)) {
        if (member.type === 'layer') {
          if (!validIds.has(member.id) || selected.has(member.id)) continue;
          itemCount++;
        } else if (itemCount < 2) {
          // Only the minimum size matters. Reuse capped descendant results
          // from the original graph, including the legacy cycle-safe walk.
          tree ??= createGroupTreeIndex(previousGroups, 2);
          itemCount += tree.descendantLayerIds(member.id).length;
        }
        members.push(member);
      }
      if (itemCount >= 2) groups.push({ ...group, members });
    }
  }

  return {
    ...role,
    decorations,
    layerOrder,
    groups,
    updatedAt: new Date().toISOString()
  };
}

export function validSelectionIds(role: RoleDocument, ids: string[]): string[] {
  if (!ids.length) return [];

  const cachedIndex = cachedLayerIndex(role.decorations);
  if (cachedIndex) {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      if (id === HEAD_LAYER_ID || cachedIndex.has(id)) {
        seen.add(id);
        result.push(id);
      }
    }
    return result;
  }

  // Most operations validate a small selection on a large role. Track only
  // requested IDs, and stop scanning as soon as every one has been found.
  if (ids.length < role.decorations.length / 4) {
    const missing = new Set(ids);
    missing.delete(HEAD_LAYER_ID);
    if (missing.size) {
      for (const decoration of role.decorations) {
        if (missing.delete(decoration.id) && missing.size === 0) break;
      }
    }
    const seen = new Set<string>();
    return ids.filter((id) => !missing.has(id) && !seen.has(id) && seen.add(id));
  }

  const valid = new Set<string>([HEAD_LAYER_ID]);
  for (const decoration of role.decorations) valid.add(decoration.id);
  return ids.filter((id) => valid.delete(id));
}
