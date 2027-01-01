import {
  GROUP_ROW_PREFIX,
  HEAD_ATOM,
  HEAD_LAYER_ID,
  HEAD_ROW_ID,
  ITEM_ROW_PREFIX
} from '../../constants/layers';
import type { DecorationGroupMember, DecorationLayer, RoleDocument } from '../../types/role';
import { descendantLayerIdsForGroup } from './groupTree';
import { clamp } from '../math';

export type LayerDragTarget =
  | { kind: 'head' }
  | { kind: 'group'; id: string }
  | { kind: 'item'; id: string };

export function moveOrderedBlock(
  order: readonly string[],
  movingIds: readonly string[],
  overIds: readonly string[],
  placement?: 'before' | 'after',
  forceBefore = false
): string[] | null {
  const movingSet = new Set(movingIds);
  const moving = order.filter((id) => movingSet.has(id));
  if (!moving.length) return null;

  const overSet = new Set(overIds.filter((id) => !movingSet.has(id)));
  let sourceStart = -1;
  let targetStart = -1;
  let firstRemainingTarget = -1;
  let lastRemainingTarget = -1;
  const remaining: string[] = [];

  for (let index = 0; index < order.length; index += 1) {
    const id = order[index];
    if (movingSet.has(id)) {
      if (sourceStart < 0) sourceStart = index;
      continue;
    }
    if (overSet.has(id)) {
      if (targetStart < 0) {
        targetStart = index;
        firstRemainingTarget = remaining.length;
      }
      lastRemainingTarget = remaining.length;
    }
    remaining.push(id);
  }
  if (sourceStart < 0 || targetStart < 0 || firstRemainingTarget < 0) return null;

  const targetIndex = forceBefore
    ? firstRemainingTarget
    : placement === 'before'
      ? firstRemainingTarget
      : placement === 'after'
        ? lastRemainingTarget + 1
        : sourceStart < targetStart
          ? lastRemainingTarget + 1
          : firstRemainingTarget;

  return [
    ...remaining.slice(0, targetIndex),
    ...moving,
    ...remaining.slice(targetIndex)
  ];
}

export function insertMembersAtAnchor(
  members: readonly DecorationGroupMember[],
  movingMembers: readonly DecorationGroupMember[],
  anchorId?: string,
  anchorGroupId?: string,
  placement?: 'before' | 'after'
): DecorationGroupMember[] {
  const anchorIndex = anchorGroupId
    ? members.findIndex((member) => member.type === 'group' && member.id === anchorGroupId)
    : anchorId
      ? members.findIndex((member) => member.type === 'layer' && member.id === anchorId)
      : -1;
  const insertIndex = anchorIndex >= 0
    ? anchorIndex + (placement === 'after' ? 1 : 0)
    : 0;
  return [...members.slice(0, insertIndex), ...movingMembers, ...members.slice(insertIndex)];
}

export function parseLayerDragTarget(rawId: string): LayerDragTarget {
  if (rawId === HEAD_ROW_ID) return { kind: 'head' };
  if (rawId.startsWith(GROUP_ROW_PREFIX)) return { kind: 'group', id: rawId.slice(GROUP_ROW_PREFIX.length) };
  if (rawId.startsWith(ITEM_ROW_PREFIX)) return { kind: 'item', id: rawId.slice(ITEM_ROW_PREFIX.length) };
  return { kind: 'item', id: rawId };
}

export function buildLayerOrder(
  decorations: readonly Pick<DecorationLayer, 'id'>[],
  headIndex = decorations.length
): string[] {
  const order = decorations.map((item) => item.id);
  const clamped = clamp(Number.isFinite(headIndex) ? Math.round(headIndex) : order.length, 0, order.length);
  order.splice(clamped, 0, HEAD_LAYER_ID);
  return order;
}

export function normalizeLayerOrder(
  layerOrder: readonly string[] | undefined,
  decorations: readonly Pick<DecorationLayer, 'id'>[]
): string[] {
  if (Array.isArray(layerOrder) && layerOrder.length === decorations.length + 1) {
    let headSeen = false;
    let decoIndex = 0;
    let matches = true;
    for (let index = 0; index < layerOrder.length; index += 1) {
      const id = layerOrder[index];
      if (id === HEAD_LAYER_ID) {
        if (headSeen) {
          matches = false;
          break;
        }
        headSeen = true;
        continue;
      }
      if (decoIndex >= decorations.length || decorations[decoIndex].id !== id) {
        matches = false;
        break;
      }
      decoIndex += 1;
    }
    if (matches && headSeen && decoIndex === decorations.length) {
      return layerOrder as string[];
    }
  }

  const remainingCounts = new Map<string, number>();
  for (let index = 0; index < decorations.length; index += 1) {
    const id = decorations[index].id;
    if (id === HEAD_LAYER_ID) continue;
    remainingCounts.set(id, (remainingCounts.get(id) ?? 0) + 1);
  }

  const normalized: string[] = [];
  let headSeen = false;
  if (Array.isArray(layerOrder)) {
    for (let index = 0; index < layerOrder.length; index += 1) {
      const id = layerOrder[index];
      if (id === HEAD_LAYER_ID) {
        if (!headSeen) {
          normalized.push(HEAD_LAYER_ID);
          headSeen = true;
        }
        continue;
      }
      const count = remainingCounts.get(id) ?? 0;
      if (count > 0) {
        normalized.push(id);
        remainingCounts.set(id, count - 1);
      }
    }
  }

  for (let index = 0; index < decorations.length; index += 1) {
    const id = decorations[index].id;
    if (id === HEAD_LAYER_ID) continue;
    const count = remainingCounts.get(id) ?? 0;
    if (count > 0) {
      normalized.push(id);
      remainingCounts.set(id, count - 1);
    }
  }

  if (!headSeen) {
    normalized.push(HEAD_LAYER_ID);
  }
  return normalized;
}

export function syncDecorationsWithLayerOrder(
  decorations: readonly DecorationLayer[],
  layerOrder: readonly string[]
): DecorationLayer[] {
  let alreadySynced = true;
  let decoIndex = 0;
  for (let index = 0; index < layerOrder.length; index += 1) {
    const id = layerOrder[index];
    if (id === HEAD_LAYER_ID) continue;
    if (decoIndex >= decorations.length || decorations[decoIndex].id !== id) {
      alreadySynced = false;
      break;
    }
    decoIndex += 1;
  }
  if (alreadySynced && decoIndex === decorations.length) {
    return decorations as DecorationLayer[];
  }

  const queues = new Map<string, DecorationLayer[]>();
  for (let index = 0; index < decorations.length; index += 1) {
    const item = decorations[index];
    const bucket = queues.get(item.id);
    if (bucket) bucket.push(item);
    else queues.set(item.id, [item]);
  }

  const ordered: DecorationLayer[] = [];
  for (let index = 0; index < layerOrder.length; index += 1) {
    const id = layerOrder[index];
    if (id === HEAD_LAYER_ID) continue;
    const bucket = queues.get(id);
    if (bucket && bucket.length > 0) {
      ordered.push(bucket.shift()!);
    }
  }
  for (const bucket of queues.values()) {
    while (bucket.length > 0) {
      ordered.push(bucket.shift()!);
    }
  }
  return ordered;
}

export function atomToLayerId(atom: string): string {
  return atom === HEAD_ATOM ? HEAD_LAYER_ID : atom;
}

export function layerIdToAtom(id: string): string {
  return id === HEAD_LAYER_ID ? HEAD_ATOM : id;
}

export function layerIdsForRole(role: RoleDocument): string[] {
  return [...normalizeLayerOrder(role.layerOrder, role.decorations)];
}

export function atomsForRole(role: RoleDocument): string[] {
  return layerIdsForRole(role).map(layerIdToAtom);
}

export function orderedLayerIds(role: RoleDocument, ids: string[]): string[] {
  const wanted = new Set(ids.map(layerIdToAtom));
  return atomsForRole(role).filter((atom) => wanted.has(atom)).map(atomToLayerId);
}

export function rowIdToAtoms(role: RoleDocument, rowId: string): string[] {
  if (rowId === HEAD_ROW_ID) return [HEAD_ATOM];
  if (rowId.startsWith(ITEM_ROW_PREFIX)) return [rowId.slice(ITEM_ROW_PREFIX.length)];
  if (rowId.startsWith(GROUP_ROW_PREFIX)) {
    const groupId = rowId.slice(GROUP_ROW_PREFIX.length);
    const group = role.groups?.find((item) => item.id === groupId);
    return group ? orderedLayerIds(role, descendantLayerIdsForGroup(role.groups ?? [], group.id)).map(layerIdToAtom) : [];
  }
  return [rowId];
}

export function deriveRoleFromLayerOrder(
  role: RoleDocument,
  nextLayerOrder: readonly string[],
  extraDecorations: Map<string, DecorationLayer> = new Map()
): RoleDocument {
  const decorationById = new Map(role.decorations.map((item) => [item.id, item] as const));
  extraDecorations.forEach((item, id) => decorationById.set(id, item));
  const decorations: DecorationLayer[] = [];
  const layerOrder: string[] = [];
  let foundHead = false;
  for (let index = 0; index < nextLayerOrder.length; index += 1) {
    if (!(index in nextLayerOrder)) continue;
    const id = nextLayerOrder[index];
    if (id === HEAD_LAYER_ID) {
      if (!foundHead) {
        layerOrder.push(HEAD_LAYER_ID);
        foundHead = true;
      }
      continue;
    }
    const item = decorationById.get(id);
    if (item) {
      decorations.push(item);
      layerOrder.push(item.id);
    }
  }
  if (!foundHead) {
    layerOrder.push(HEAD_LAYER_ID);
  }
  return {
    ...role,
    decorations,
    layerOrder,
    updatedAt: new Date().toISOString()
  };
}

export function deriveRoleFromAtoms(
  role: RoleDocument,
  atoms: string[],
  extraDecorations: Map<string, DecorationLayer> = new Map()
): RoleDocument {
  const decorationById = new Map(role.decorations.map((item) => [item.id, item] as const));
  extraDecorations.forEach((item, id) => decorationById.set(id, item));
  const decorations: DecorationLayer[] = [];
  const layerOrder: string[] = [];
  let foundHead = false;
  for (let index = 0; index < atoms.length; index += 1) {
    if (!(index in atoms)) continue;
    const atom = atoms[index];
    if (atom === HEAD_ATOM) {
      if (!foundHead) {
        layerOrder.push(HEAD_LAYER_ID);
        foundHead = true;
      }
      continue;
    }
    if (atom === HEAD_LAYER_ID) continue;
    const item = decorationById.get(atom);
    if (item) {
      decorations.push(item);
      layerOrder.push(item.id);
    }
  }
  if (!foundHead) {
    layerOrder.push(HEAD_LAYER_ID);
  }
  return {
    ...role,
    decorations,
    layerOrder,
    updatedAt: new Date().toISOString()
  };
}
