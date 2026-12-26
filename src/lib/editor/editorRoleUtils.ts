import type { DecorationLayer, RoleDocument } from '../../types/role';
import {
  DEFAULT_POSITION_RANGE,
  HEAD_DECO_MAX_SCALE,
  HEAD_DECO_MIN_SCALE,
  MAX_POSITION_RANGE,
  ORIGINAL_DECO_MAX_RATIO,
  ORIGINAL_DECO_MAX_SCALE,
  ORIGINAL_DECO_MIN_RATIO,
  ORIGINAL_DECO_MIN_SCALE
} from '../../constants/editor';
import { clamp } from '../math';
import { normalizeLayerOrder } from './layerOrdering';
import { cloneGroup, normalizeGroupsForRole } from './groupTree';
import { cachedLayerIndex } from './decorationEdits';

export function cloneRole(role: RoleDocument): RoleDocument {
  return {
    ...role,
    decorations: role.decorations.map((item) => ({ ...item })),
    layerOrder: [...normalizeLayerOrder(role.layerOrder, role.decorations)],
    groups: (role.groups ?? []).map(cloneGroup),
    partFrames: { ...role.partFrames },
    partScales: { ...role.partScales },
    headLayer: { ...role.headLayer }
  };
}

export function touch(role: RoleDocument): RoleDocument {
  return { ...role, updatedAt: new Date().toISOString() };
}

export function orderedSelectedDecorations(role: RoleDocument, selectedIds: string[]): DecorationLayer[] {
  if (selectedIds.length === 0) return [];
  const items = role.decorations;
  if (selectedIds.length < items.length / 4) {
    const index = cachedLayerIndex(items);
    if (index?.size === items.length) {
      const positions: number[] = [];
      const seen = new Set<number>();
      for (const id of selectedIds) {
        const position = index.get(id);
        if (position !== undefined && !seen.has(position)) {
          seen.add(position);
          positions.push(position);
        }
      }
      positions.sort((a, b) => a - b);
      return positions.map((position) => items[position]);
    }
  }
  const selected = new Set(selectedIds);
  return items.filter((deco) => selected.has(deco.id));
}

export function getFirstSelected(role: RoleDocument, selectedIds: string[]): DecorationLayer | undefined {
  if (selectedIds.length === 0) return undefined;
  const items = role.decorations;
  // Reuse the point-edit index if it already exists; don't build a full
  // map just to find a first selection. Duplicates must keep first-wins.
  if (selectedIds.length < items.length / 4) {
    const index = cachedLayerIndex(items);
    if (index?.size === items.length) {
      let first = items.length;
      for (const id of selectedIds) {
        const position = index.get(id);
        if (position !== undefined && position < first) first = position;
      }
      return items[first];
    }
  }
  if (selectedIds.length === 1) {
    const id = selectedIds[0];
    return role.decorations.find((deco) => deco.id === id);
  }
  const selected = new Set(selectedIds);
  return role.decorations.find((deco) => selected.has(deco.id));
}

export function positionRangeFromRole(role: RoleDocument): number {
  const raw = role.positionRange;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_POSITION_RANGE) : DEFAULT_POSITION_RANGE;
}

export function clampDecoRatio(value: number): number {
  return clamp(Math.abs(value), ORIGINAL_DECO_MIN_RATIO, ORIGINAL_DECO_MAX_RATIO);
}

function isHeadDecoLayer(item: DecorationLayer): boolean {
  return item.code === 'head';
}

export function decorationScaleBounds(item: DecorationLayer): { min: number; max: number } {
  if (isHeadDecoLayer(item)) return { min: HEAD_DECO_MIN_SCALE, max: HEAD_DECO_MAX_SCALE };
  return { min: ORIGINAL_DECO_MIN_SCALE, max: ORIGINAL_DECO_MAX_SCALE };
}


export function clampDecoScaleForLayer(value: number, item: DecorationLayer): number {
  const { min, max } = decorationScaleBounds(item);
  return clamp(Math.abs(value), min, max);
}

export function syncGroups(role: RoleDocument): RoleDocument {
  const groups = normalizeGroupsForRole(role);
  return { ...role, layerOrder: normalizeLayerOrder(role.layerOrder, role.decorations), groups };
}

