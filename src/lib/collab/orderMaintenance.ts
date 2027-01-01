import type * as Y from 'yjs';
import { yMapItem } from './yjsInternals';

// Local transaction metadata, not sent across the wire.
export const ORDER_MAINTENANCE_ITEMS = Symbol('orderMaintenanceItems');
export const ORDER_MAINTENANCE_FIELD = 'rk';

export function formatOrderMaintenanceMarker(current: Y.Item, origin: Y.Item): string {
  return `${current.id.client}:${current.id.clock}/${origin.id.client}:${origin.id.clock}`;
}

export function stampOrderMaintenance(
  entry: Y.Map<unknown>,
  oldItem: Y.Item,
  nextItem: Y.Item,
  transaction: Y.Transaction
): void {
  const basis = entry.get(ORDER_MAINTENANCE_FIELD);
  const oldId = `${oldItem.id.client}:${oldItem.id.clock}`;
  const start = typeof basis === 'string' && basis.startsWith(`${oldId}/`) ? basis.slice(oldId.length + 1) : oldId;
  entry.set(ORDER_MAINTENANCE_FIELD, `${nextItem.id.client}:${nextItem.id.clock}/${start}`);
  const marker = yMapItem(entry, ORDER_MAINTENANCE_FIELD);
  if (!marker) return;
  let pairs = transaction.meta.get(ORDER_MAINTENANCE_ITEMS) as Array<readonly [Y.Item, Y.Item]> | undefined;
  if (!pairs) {
    pairs = [];
    transaction.meta.set(ORDER_MAINTENANCE_ITEMS, pairs);
  }
  pairs.push([nextItem, marker]);
}
