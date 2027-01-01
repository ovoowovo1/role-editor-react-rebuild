import {
  LIVE_MOTION_LIMIT,
  MIN_COMPACT_TRANSFORM_ITEMS
} from './compactTransformProtocol';

export const COMPACT_TRANSFORM_FIELDS = ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const;
export const COMPACT_TRANSFORM_MASK_MAX = 31;
export const COMPACT_ITEM_LEGACY_BASE_BYTES = 41;

export function varUintByteLength(n: number): number {
  return n < 128 ? 1 : n < 16384 ? 2 : n < 2097152 ? 3 : 4;
}

export function isValidCompactTransformMaskAndCount(
  mask: number,
  count: number,
  prefixBytes: number,
  headerBytes = 0
): boolean {
  if (mask > COMPACT_TRANSFORM_MASK_MAX || count < MIN_COMPACT_TRANSFORM_ITEMS) return false;
  return count * (COMPACT_ITEM_LEGACY_BASE_BYTES + prefixBytes) + headerBytes <= LIVE_MOTION_LIMIT;
}
