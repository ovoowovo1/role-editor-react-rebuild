import * as Y from 'yjs';
import { yMapRaw } from './yjsInternals';

const SLOT_PREFIX = 'placement:';
const enabled = new WeakSet<Y.Doc>();
const compact = new WeakSet<Y.Doc>();

export function enablePlacementSlots(doc: Y.Doc, compactMode = false): void {
  enabled.add(doc);
  if (compactMode === true) compact.add(doc);
}

export function hasCompactPlacementMode(doc: Y.Doc): boolean {
  return compact.has(doc);
}

export function hasPlacementMode(doc: Y.Doc): boolean {
  return enabled.has(doc);
}
export const isPlacementSlot = (key: string | null): key is string => key?.startsWith(SLOT_PREFIX) === true;

export function hasPlacementSlot(keys: Iterable<string | null>): boolean {
  for (const key of keys) if (isPlacementSlot(key)) return true;
  return false;
}

export type Placement = {
  sequence: number;
  parent: string | null;
  slot: string;
  order?: string;
  generation?: string;
  timestamp?: string;
};

export function parsePlacement(slot: string, value: unknown): Placement | undefined {
  if (!Array.isArray(value) || (value.length !== 2 && value.length !== 5)) return;
  if (!Number.isSafeInteger(value[0]) || value[0] < 1 || (value[1] !== null && typeof value[1] !== 'string')) return;
  if (value.length === 2) return { sequence: value[0], parent: value[1], slot };
  if (value[1] !== null && typeof value[2] !== 'string') return;
  if (typeof value[3] !== 'string') return;
  const encodedTime: unknown = value[4];
  const timestamp =
    typeof encodedTime === 'string'
      ? encodedTime
      : typeof encodedTime === 'number' && Number.isSafeInteger(encodedTime) && Math.abs(encodedTime) <= 8.64e15
        ? new Date(encodedTime).toISOString()
        : undefined;
  if (encodedTime !== null && timestamp === undefined) return;
  return { sequence: value[0], parent: value[1], slot, order: value[2] ?? undefined, generation: value[3], timestamp };
}

export function placements(entity: Y.Map<unknown>): Placement[] {
  const values: Placement[] = [];
  entity.forEach((value, key) => {
    if (!isPlacementSlot(key)) return;
    const parsed = parsePlacement(key, value);
    if (parsed) values.push(parsed);
  });
  return values;
}

export function laterPlacement(a: Placement, b?: Placement): boolean {
  return !b || a.sequence > b.sequence || (a.sequence === b.sequence && a.slot > b.slot);
}

export function latestPlacement(entity: Y.Map<unknown>, eligible: (placement: Placement) => boolean): Placement | undefined {
  let latest: Placement | undefined;
  for (const placement of placements(entity)) {
    if (eligible(placement) && laterPlacement(placement, latest)) latest = placement;
  }
  return latest;
}

const SLOT_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function placementSlotForWrite(doc: Y.Doc, entity: Y.Map<unknown>): string {
  const legacy = SLOT_PREFIX + doc.clientID;
  if (!hasCompactPlacementMode(doc) || !Number.isInteger(doc.clientID) || doc.clientID < 0 || doc.clientID > 0xffffffff || yMapRaw(entity).has(legacy))
    return legacy;

  // Yjs's client IDs are 32-bit integers. The marker makes a packed alias
  // disjoint from decimal client IDs. An existing decimal slot (including
  // its Undo tombstone) keeps its original register.
  let remainder = doc.clientID;
  let token = '';
  do {
    token = SLOT_DIGITS[remainder % 64] + token;
    remainder = Math.floor(remainder / 64);
  } while (remainder > 0);
  const alias = SLOT_PREFIX + '~' + token;
  return alias.length < legacy.length ? alias : legacy;
}

function placementFrontier(doc: Y.Doc): number {
  let frontier = 1;
  for (const client of doc.store.clients.keys()) frontier += Y.getState(doc.store, client);
  return frontier;
}

/** Only for one synchronous local placement-writing batch. Remote clocks
 * cannot advance inside that batch; the local clock advances on each write.
 * Lazily sum the remote authors once, so empty batches do no extra work.
 */
export function createLocalPlacementFrontier(doc: Y.Doc): () => number {
  let remote: number | undefined;
  const client = doc.clientID;
  return () => {
    if (remote === undefined) remote = placementFrontier(doc) - Y.getState(doc.store, client);
    return remote + Y.getState(doc.store, client);
  };
}

export function setPlacement(
  doc: Y.Doc,
  entity: Y.Map<unknown>,
  parent: string | null,
  detail?: { order: string | null; generation: string; timestamp: string | null },
  frontier = placementFrontier(doc)
): void {
  // The local frontier never goes backwards on Undo. An observed live
  // slot may carry a greater sequence than the partially replayed frontier.
  const sequence = Math.max(frontier, (latestPlacement(entity, () => true)?.sequence ?? 0) + 1);
  if (!Number.isSafeInteger(sequence)) return;
  let time: number | string | null = detail?.timestamp ?? null;
  if (typeof time === 'string') {
    const parsed = Date.parse(time);
    if (Number.isFinite(parsed) && new Date(parsed).toISOString() === time) time = parsed;
  }
  entity.set(placementSlotForWrite(doc, entity), detail ? [sequence, parent, detail.order, detail.generation, time] : [sequence, parent]);
}

export function initializeRecreatedPlacement(doc: Y.Doc, entity: Y.Map<unknown>, parent: string | null, frontier?: () => number): void {
  // Keep a baseline distinct from editable per-client slots. If the destination
  // vanishes concurrently, legacy edges to the prior entity must not surface.
  entity.set(SLOT_PREFIX + 'recreated-root', [1, null]);
  if (parent !== null) setPlacement(doc, entity, parent, undefined, frontier?.());
}
