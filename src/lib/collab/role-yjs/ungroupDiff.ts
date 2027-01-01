import * as Y from 'yjs';
import type { DecorationGroup, DecorationGroupMember } from '../../../types/role';
import {
  DEFERRED_UNGROUP,
  GROUP_LINEAGE,
  UNGROUP_INTENTS,
  deferredPromotionIds,
  latestUngroupAcks,
  liveUngroupIntents,
  needsRootExit,
  recordRootExit,
  type UngroupAck
} from '../ungroupIntent';
import { hasPlacementMode } from '../rolePlacementSlots';
import { yMapItem, yTypeItem } from '../yjsInternals';
import { memberKey } from './roots';
import { sameMembers } from './membershipWrite';
import type { ReadyWriteContext } from './writeContext';

export interface PendingRootExit {
  id: string;
  edge: Y.Item;
  entity: Y.Map<unknown>;
}

export function findDraggedLayerRootExit(
  doc: Y.Doc,
  ctx: ReadyWriteContext,
  draggedLayer: string | undefined,
  beforeGroups: readonly DecorationGroup[],
  afterGroups: readonly DecorationGroup[],
  validMembers: (group: DecorationGroup) => readonly DecorationGroupMember[]
): PendingRootExit | undefined {
  const { decoMap, groupMap, staleLayer, staleGroup } = ctx;
  if (!draggedLayer || hasPlacementMode(doc) || staleLayer(draggedLayer)) return undefined;
  const entity = decoMap.get(draggedLayer);
  if (!entity || !yTypeItem(entity) || !doc.share.has(UNGROUP_INTENTS)) return undefined;
  const key = memberKey({ type: 'layer', id: draggedLayer });
  const stillGrouped = afterGroups.some((group) =>
    validMembers(group).some((member) => memberKey(member) === key)
  );
  if (stillGrouped) return undefined;
  for (const group of beforeGroups) {
    if (staleGroup(group.id) || !validMembers(group).some((member) => memberKey(member) === key)) continue;
    const map = groupMap.get(group.id)?.get('members');
    const edge = map instanceof Y.Map ? yMapItem(map, key) : undefined;
    if (edge && !edge.deleted && needsRootExit(doc, entity, edge)) {
      return { id: draggedLayer, edge, entity };
    }
  }
  return undefined;
}

/**
 * The logical parent may temporarily display children of a latent group
 * even if the winning physical promotion was already undone. A real move
 * away from that parent must also retire the underlying deferred claim.
 */
export function retireLatentDeferredClaims(
  doc: Y.Doc,
  ctx: ReadyWriteContext,
  beforeGroups: readonly DecorationGroup[],
  afterGroupById: ReadonlyMap<string, DecorationGroup>,
  groupsRefChanged: boolean,
  validMembers: (group: DecorationGroup) => readonly DecorationGroupMember[]
): void {
  const { decoMap, groupMap, staleLayer, staleGroup } = ctx;
  if (
    hasPlacementMode(doc) ||
    !groupsRefChanged ||
    groupMap.size <= beforeGroups.length ||
    !doc.share.has(UNGROUP_INTENTS)
  ) {
    return;
  }
  const active = new Set([...liveUngroupIntents(doc)].map((intent) => intent.generation));
  if (!active.size) return;
  for (const parent of beforeGroups) {
    if (staleGroup(parent.id)) continue;
    const next = afterGroupById.get(parent.id);
    const removed = new Set(
      validMembers(parent)
        .filter((member) => member.type === 'layer')
        .map(memberKey)
    );
    if (next) {
      for (const member of validMembers(next)) removed.delete(memberKey(member));
    }
    if (!removed.size) continue;
    const rawParent = groupMap.get(parent.id)?.get('members');
    if (!(rawParent instanceof Y.Map)) continue;
    for (const key of rawParent.keys()) {
      if (!key.startsWith('g:')) continue;
      const hidden = groupMap.get(key.slice(2));
      const generation = hidden?.get(GROUP_LINEAGE);
      if (
        !hidden ||
        hidden.get(DEFERRED_UNGROUP) !== true ||
        typeof generation !== 'string' ||
        !active.has(generation)
      ) {
        continue;
      }
      const hiddenMembers = hidden.get('members');
      if (!(hiddenMembers instanceof Y.Map)) continue;
      for (const member of removed) {
        const id = member.slice(2);
        const entity = decoMap.get(id);
        if (!entity || staleLayer(id)) continue;
        const promotions = deferredPromotionIds(hidden, member);
        if (!promotions.length) continue;
        for (const promotion of promotions) recordRootExit(doc, entity, { id: promotion });
        hiddenMembers.delete(member);
        ctx.markMutated();
      }
    }
  }
}

export function collectUngroupAcknowledgements(
  doc: Y.Doc,
  ctx: ReadyWriteContext,
  afterGroups: readonly DecorationGroup[],
  beforeGroupById: ReadonlyMap<string, DecorationGroup>,
  validMembers: (group: DecorationGroup) => readonly DecorationGroupMember[],
  transactionStart: number
): UngroupAck[] {
  const { decoMap, staleGroup } = ctx;
  const known = new Set<string>();
  const newLayers: Y.ID[] = [];
  for (const group of afterGroups) {
    if (staleGroup(group.id)) continue;
    const beforeGroup = beforeGroupById.get(group.id);
    const priorMembers = beforeGroup ? validMembers(beforeGroup) : [];
    const members = validMembers(group);
    if (sameMembers(priorMembers, members)) continue;
    const old = new Set(priorMembers.map(memberKey));
    for (const member of members) {
      const key = memberKey(member);
      if (member.type !== 'layer' || old.has(key) || known.has(key)) continue;
      known.add(key);
      const entity = decoMap.get(member.id);
      const item = entity ? yTypeItem(entity) : null;
      if (item) newLayers.push(item.id);
    }
  }
  return latestUngroupAcks(doc, newLayers, transactionStart);
}
