import { explicitlyDraggedLayerId, explicitlyUngroupedId } from '../../editor/ungroupCommandIntent';
import {
  GROUP_LINEAGE,
  TRACK_MEMBERSHIP_ORIGIN,
  UNGROUP_INTENTS,
  commitUngroupAcks,
  groupGeneration,
  liveUngroupIntents,
  recordRootExit,
  suppressDeferredMember,
  recordUngroupIntent,
  type UngroupAck
} from '../ungroupIntent';
import { stampOrderMaintenance } from '../orderMaintenance';
import { yMapItem, yTypeItem } from '../yjsInternals';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import type { DecorationGroup, DecorationGroupMember, DecorationLayer, RoleDocument } from '../../../types/role';
import { changedDecorationIndices } from '../../editor/decorationEdits';
import type { RoleHistoryPatch } from '../../editor/editorHistoryTypes';
import { normalizeLayerOrder } from '../../editor/layerOrdering';
import { MAX_DENSE_MEMBER_BATCH, generateKeyBetween } from '../fractionalIndex';
import { markGroupGeneration } from '../rolePlacementOverlay';
import { hasPlacementMode } from '../rolePlacementSlots';
import { localOrderUpdates, type CompactOrder } from './orderKeys';
import { BODY_PARTS, DECO_SCALAR_KEYS, HEAD_LAYER_SCALAR_KEYS, LOCAL_YJS_ORIGIN, ensureHeadLayerMap, memberKey, rememberSource } from './roots';
import { findSameOrderChangedDecorationIndices, tryApplySimpleLayerDiff, unclaimedDeletionIds } from './simpleDiff';
import { beginYDocWriteContext, replaceYDocFromRole, writeDecorationMap, writeGroupMap, type ReadyWriteContext } from './writeContext';
import { prepareMembershipWrite, sameMembers, type MembershipWrite } from './membershipWrite';
import { tryApplyDirectRolePatchToYDoc } from './patchWrite';
import { collectUngroupAcknowledgements, findDraggedLayerRootExit, retireLatentDeferredClaims } from './ungroupDiff';

export { replaceYDocFromRole };

function syncGroupMembersMap(
  membersMap: Y.Map<string>,
  previousMembers: readonly DecorationGroupMember[],
  nextMembers: readonly DecorationGroupMember[],
  mayCompactMemberInsert: boolean
): boolean {
  const currentKeys = new Map<string, string>();
  membersMap.forEach((value, key) => {
    if (typeof value === 'string') currentKeys.set(key, value);
  });

  const targetKeys = nextMembers.map(memberKey);
  const targetSet = new Set(targetKeys);
  const previous = previousMembers.map(memberKey);
  let removed = false;
  for (const key of previous) {
    if (!targetSet.has(key) && currentKeys.delete(key)) {
      membersMap.delete(key);
      removed = true;
    }
  }
  const added = targetKeys.length - previous.length;
  const compactOrder: CompactOrder | undefined = !mayCompactMemberInsert
    ? undefined
    : added === 1
      ? 'bounded'
      : !removed && added >= 2 && added <= MAX_DENSE_MEMBER_BATCH
        ? 'member-batch'
        : undefined;
  const updates = localOrderUpdates(previous, targetKeys, currentKeys, compactOrder);
  updates.forEach((orderKey, key) => {
    membersMap.set(key, orderKey);
  });
  return removed || updates.size > 0;
}

function applyMetadataAndHeadDiff(ctx: ReadyWriteContext, before: RoleDocument, after: RoleDocument): Y.Map<unknown> {
  const { meta, write, writePositionRange } = ctx;
  if (before.name !== after.name) write(meta, 'name', after.name);
  if (before.camp !== after.camp) write(meta, 'camp', after.camp);
  if (before.gender !== after.gender) write(meta, 'gender', after.gender);
  if (before.positionRange !== after.positionRange) writePositionRange(after.positionRange);

  for (const part of BODY_PARTS) {
    if (before.parts[part] !== after.parts[part]) {
      write(meta, `part.${part}`, after.parts[part]);
    }
    if (before.partFrames[part] !== after.partFrames[part]) {
      write(meta, `partFrame.${part}`, after.partFrames[part]);
    }
    if (before.partScales[part] !== after.partScales[part]) {
      write(meta, `partScale.${part}`, after.partScales[part]);
    }
  }

  const headMap = ensureHeadLayerMap(meta);
  for (const key of HEAD_LAYER_SCALAR_KEYS) {
    if (before.headLayer[key] !== after.headLayer[key]) {
      write(headMap, key, after.headLayer[key]);
    }
  }
  return headMap;
}

function applyDecorationStructureDiff(
  ctx: ReadyWriteContext,
  before: RoleDocument,
  beforeDecoById: ReadonlyMap<string, DecorationLayer> | undefined,
  after: RoleDocument,
  headMap: Y.Map<unknown>,
  membership: MembershipWrite,
  compactSingleOrder: CompactOrder | undefined,
  transaction: Y.Transaction,
  recordEntry: (kind: 'layers' | 'groups', id: string, entry?: Y.Map<unknown>) => void
): void {
  const { decoMap, staleLayer, write } = ctx;
  const afterDecoById = beforeDecoById ? new Map(after.decorations.map(item => [item.id, item] as const)) : undefined;

  for (const id of beforeDecoById?.keys() ?? []) {
    if (!afterDecoById?.has(id)) recordEntry('layers', id);
    if (!afterDecoById?.has(id) && decoMap.has(id) && !staleLayer(id)) {
      decoMap.delete(id);
      ctx.markMutated();
    }
  }

  // Collect existing orderKeys from Y.Doc (including HEAD_LAYER_ID)
  const currentLayerKeys = new Map<string, string>();
  const currentHeadKey = headMap.get('orderKey');
  if (typeof currentHeadKey === 'string') currentLayerKeys.set(HEAD_LAYER_ID, currentHeadKey);
  decoMap.forEach((entry, id) => {
    if (entry instanceof Y.Map && typeof entry.get('orderKey') === 'string') {
      currentLayerKeys.set(id, entry.get('orderKey') as string);
    }
  });

  const maintenance = new Set<string>();
  const targetOrder = normalizeLayerOrder(after.layerOrder, after.decorations);
  const orderUpdates = localOrderUpdates(
    normalizeLayerOrder(before.layerOrder, before.decorations).filter(id => !staleLayer(id)),
    targetOrder.filter(id => !staleLayer(id)),
    currentLayerKeys,
    compactSingleOrder,
    id => maintenance.add(id)
  );

  for (const [id, afterDeco] of afterDecoById ?? []) {
    if (staleLayer(id)) continue;
    const beforeDeco = beforeDecoById?.get(id);
    let entry = decoMap.get(id);
    if (!beforeDeco) {
      if (entry) continue;
      entry = new Y.Map<unknown>();
      writeDecorationMap(entry, afterDeco, orderUpdates.get(id) ?? currentLayerKeys.get(id) ?? generateKeyBetween(null, null));
      membership.rememberRecreatedMember(decoMap, { type: 'layer', id }, entry);
      decoMap.set(id, entry);
      recordEntry('layers', id, entry);
      orderUpdates.delete(id);
      ctx.markMutated();
      continue;
    }

    if (!(entry instanceof Y.Map)) continue;
    if (beforeDeco !== afterDeco) {
      for (const key of DECO_SCALAR_KEYS) {
        if (beforeDeco[key] !== afterDeco[key]) {
          write(entry, key, afterDeco[key]);
        }
      }
    }
  }

  orderUpdates.forEach((newKey, id) => {
    const entry = id === HEAD_LAYER_ID ? headMap : decoMap.get(id);
    if (!(entry instanceof Y.Map) || entry.get('orderKey') === newKey) return;
    const old = maintenance.has(id) ? yMapItem(entry, 'orderKey') : undefined;
    entry.set('orderKey', newKey);
    const next = old && yMapItem(entry, 'orderKey');
    if (old && next) stampOrderMaintenance(entry, old, next, transaction);
    ctx.markMutated();
  });
}

function applyGroupStructureDiff(
  ctx: ReadyWriteContext,
  doc: Y.Doc,
  membership: MembershipWrite,
  beforeGroups: readonly DecorationGroup[],
  afterGroups: readonly DecorationGroup[],
  beforeGroupById: ReadonlyMap<string, DecorationGroup>,
  afterGroupById: ReadonlyMap<string, DecorationGroup>,
  validMembers: (group: DecorationGroup) => readonly DecorationGroupMember[],
  recordEntry: (kind: 'layers' | 'groups', id: string, entry?: Y.Map<unknown>) => void
): void {
  const { groupMap, staleGroup, write, decoMap } = ctx;
  // Equal snapshot groups carry no local group intent. Remote group edits
  // remain intact; duplicate IDs retain the existing full writer semantics.
  if (
    beforeGroupById.size === beforeGroups.length &&
    beforeGroups.length === afterGroups.length &&
    (beforeGroups === afterGroups ||
      beforeGroups.every((group, i) => {
        const next = afterGroups[i];
        return (
          group === next || (group.id === next.id && group.name === next.name && group.visible === next.visible && sameMembers(group.members, next.members))
        );
      }))
  )
    return;
  for (const id of beforeGroupById.keys()) {
    if (!afterGroupById.has(id)) recordEntry('groups', id);
    if (!afterGroupById.has(id) && groupMap.has(id) && !staleGroup(id)) {
      groupMap.delete(id);
      ctx.markMutated();
    }
  }

  const currentGroupKeys = new Map<string, string>();
  groupMap.forEach((entry, id) => {
    if (entry instanceof Y.Map && typeof entry.get('orderKey') === 'string') {
      currentGroupKeys.set(id, entry.get('orderKey') as string);
    }
  });
  const groupOrderUpdates = localOrderUpdates(
    beforeGroups.map(g => g.id).filter(id => !staleGroup(id)),
    afterGroups.map(g => g.id).filter(id => !staleGroup(id)),
    currentGroupKeys
  );

  for (const afterGroup of afterGroups) {
    if (staleGroup(afterGroup.id)) continue;
    const beforeGroup = beforeGroupById.get(afterGroup.id);
    let entry = groupMap.get(afterGroup.id);
    if (!beforeGroup) {
      if (entry) {
        const lineage = entry.get(GROUP_LINEAGE);
        if (typeof lineage !== 'string' || ![...liveUngroupIntents(doc)].some(intent => intent.generation === lineage)) continue;
      }
      entry = new Y.Map<unknown>();
      writeGroupMap(
        entry,
        { ...afterGroup, members: membership.useOverlay ? [] : validMembers(afterGroup).slice() },
        groupOrderUpdates.get(afterGroup.id) ?? currentGroupKeys.get(afterGroup.id) ?? generateKeyBetween(null, null)
      );
      if (membership.useOverlay) markGroupGeneration(doc, entry);
      membership.rememberRecreatedMember(groupMap, { type: 'group', id: afterGroup.id }, entry);
      groupMap.set(afterGroup.id, entry);
      recordEntry('groups', afterGroup.id, entry);
      groupOrderUpdates.delete(afterGroup.id);
      ctx.markMutated();
      continue;
    }

    if (!(entry instanceof Y.Map)) continue;
    if (beforeGroup.name !== afterGroup.name) {
      write(entry, 'name', afterGroup.name);
    }
    if (beforeGroup.visible !== afterGroup.visible) {
      write(entry, 'visible', afterGroup.visible);
    }
    const previousMembers = validMembers(beforeGroup);
    const nextMembers = validMembers(afterGroup);
    if (!membership.useOverlay && !sameMembers(previousMembers, nextMembers)) {
      const previousMap = entry.get('members');
      const membersMap = previousMap instanceof Y.Map ? previousMap : new Y.Map<string>();
      if (membersMap !== previousMap) {
        entry.set('members', membersMap);
        ctx.markMutated();
      }
      if (entry.has(GROUP_LINEAGE))
        for (const member of nextMembers) {
          const key = memberKey(member);
          if (member.type === 'layer' && suppressDeferredMember(entry, key, decoMap.get(member.id))) membersMap.delete(key);
        }
      if (syncGroupMembersMap(membersMap as Y.Map<string>, previousMembers, nextMembers, !hasPlacementMode(doc))) ctx.markMutated();
    }
  }

  groupOrderUpdates.forEach((newKey, id) => {
    const entry = groupMap.get(id);
    if (entry instanceof Y.Map && entry.get('orderKey') !== newKey) {
      entry.set('orderKey', newKey);
      ctx.markMutated();
    }
  });
}

export function applyRoleDiffToYDoc(doc: Y.Doc, before: RoleDocument, after: RoleDocument, origin: unknown = LOCAL_YJS_ORIGIN): boolean {
  const ctx = beginYDocWriteContext(doc, before, after, origin);
  if (!ctx.ready) return ctx.mutated;
  const { meta, decoMap, groupMap, source, staleLayer, staleGroup, write } = ctx;
  const explicitUngroup = explicitlyUngroupedId(after);
  const draggedLayer = explicitlyDraggedLayerId(after);
  const explicitMembers = explicitUngroup === undefined ? undefined : before.groups?.find(group => group.id === explicitUngroup)?.members;
  const directLayerUngroup = explicitMembers && explicitMembers.length >= 2 && explicitMembers.every(member => member.type === 'layer');

  const indices = changedDecorationIndices(before, after) ?? findSameOrderChangedDecorationIndices(before, after);
  if (indices) {
    doc.transact(() => {
      for (const index of indices) {
        const prev = before.decorations[index];
        const next = after.decorations[index];
        const entry = decoMap.get(next.id);
        // A concurrent deletion must not be undone by a stale transform.
        if (!(entry instanceof Y.Map) || staleLayer(next.id)) continue;
        for (const key of DECO_SCALAR_KEYS) {
          if (prev[key] === next[key]) continue;
          write(entry, key, next[key]);
        }
      }
      ctx.commitUpdatedAt();
    }, origin);
    return ctx.isMutated();
  }

  const simpleResult = tryApplySimpleLayerDiff(doc, ctx, before, after, origin);
  if (simpleResult !== null) return simpleResult;

  let acknowledgements: UngroupAck[] = [];
  doc.transact(transaction => {
    const transactionStart = Y.getState(doc.store, doc.clientID);
    const explicitGroupEntry = directLayerUngroup && explicitUngroup !== undefined && !staleGroup(explicitUngroup) ? groupMap.get(explicitUngroup) : undefined;
    const target = explicitGroupEntry ? yTypeItem(explicitGroupEntry) : undefined;
    const generation = target ? groupGeneration(target) : undefined;
    const ungroupedMembers =
      target && explicitMembers
        ? explicitMembers.flatMap(member => {
            const entity = staleLayer(member.id) ? undefined : decoMap.get(member.id);
            const item = entity ? yTypeItem(entity) : null;
            return item ? [item.id] : [];
          })
        : [];
    const start = target ? Y.getState(doc.store, doc.clientID) : 0;
    const headMap = applyMetadataAndHeadDiff(ctx, before, after);

    if (before.decorations === after.decorations && before.layerOrder === after.layerOrder && before.groups === after.groups) {
      ctx.commitUpdatedAt();
      return;
    }

    // Resolve conflicts against the document before deleting any layers.
    const beforeGroups = before.groups ?? [];
    const afterGroups = after.groups ?? [];
    const sameGroupsRef = beforeGroups === afterGroups;
    const beforeGroupById = new Map(beforeGroups.map(g => [g.id, g] as const));
    const afterGroupById = sameGroupsRef ? beforeGroupById : new Map(afterGroups.map(g => [g.id, g] as const));
    // Resolve identity before this transaction deletes any local members.
    const staleMembers = new Set<string>();
    if (!sameGroupsRef || draggedLayer) {
      const groupList = sameGroupsRef ? beforeGroups : [...beforeGroups, ...afterGroups];
      for (const group of groupList) {
        for (const member of group.members) {
          if (member.type === 'layer' ? staleLayer(member.id) : staleGroup(member.id)) {
            staleMembers.add(memberKey(member));
          }
        }
      }
    }
    const validMembers = (group: DecorationGroup) => (staleMembers.size ? group.members.filter(member => !staleMembers.has(memberKey(member))) : group.members);

    // Discard losing claims in the same undoable transaction as the edit.
    const deletedIds = unclaimedDeletionIds(doc, ctx, before, after);
    const beforeDecoById =
      deletedIds === undefined && before.decorations !== after.decorations ? new Map(before.decorations.map(item => [item.id, item] as const)) : undefined;
    const rootExit = findDraggedLayerRootExit(doc, ctx, draggedLayer, beforeGroups, afterGroups, validMembers);
    retireLatentDeferredClaims(doc, ctx, beforeGroups, afterGroupById, before.groups !== after.groups, validMembers);
    const membership = prepareMembershipWrite(
      doc,
      ctx,
      after,
      headMap,
      beforeDecoById,
      beforeGroups,
      afterGroups,
      beforeGroupById,
      afterGroupById,
      validMembers
    );

    if (membership.editingMembership && !membership.trackPlacements) {
      transaction.meta.set(TRACK_MEMBERSHIP_ORIGIN, true);
    }
    // An author creating an edge after receiving an explicit Ungroup cannot
    // be the unseen original reparent for that group. Retain one causal
    // floor per author and Ungroup, instead of a marker on each later root drop.
    // Ungroup itself cannot replay an unseen older transfer. Skip its
    // acknowledgement; retain conservative tracking on a later root drop.
    if (explicitUngroup === undefined && !membership.trackPlacements && membership.editingMembership && doc.share.has(UNGROUP_INTENTS)) {
      acknowledgements = collectUngroupAcknowledgements(doc, ctx, afterGroups, beforeGroupById, validMembers, transactionStart);
    }
    // Share the lookup tables across transforms, but keep structural changes
    // local to the new snapshot, including a deliberate delete then re-add.
    const nextSource = source && { ...source };
    function recordEntry(kind: 'layers' | 'groups', id: string, entry?: Y.Map<unknown>) {
      if (!source || !nextSource) return;
      if (nextSource[kind] === source[kind]) nextSource[kind] = new Map(source[kind]);
      if (entry) nextSource[kind].set(id, entry);
      else nextSource[kind].delete(id);
    }

    if (deletedIds !== undefined) {
      for (const id of deletedIds) {
        recordEntry('layers', id);
        decoMap.delete(id);
      }
      ctx.markMutated();
    } else if (before.decorations !== after.decorations || before.layerOrder !== after.layerOrder) {
      const delta = after.decorations.length - before.decorations.length;
      const compactSingleOrder: CompactOrder | undefined =
        delta === 1 && before.groups === after.groups
          ? 'all'
          : delta >= 2 && delta <= 16 && before.groups === after.groups
            ? 'edge-batch'
            : delta === 0 && !membership.editingMembership
              ? 'move'
              : undefined;
      applyDecorationStructureDiff(ctx, before, beforeDecoById, after, headMap, membership, compactSingleOrder, transaction, recordEntry);
    }
    applyGroupStructureDiff(ctx, doc, membership, beforeGroups, afterGroups, beforeGroupById, afterGroupById, validMembers, recordEntry);

    const overlayEdited = membership.commitPlacements();
    rememberSource(doc, meta, after, nextSource, false);
    ctx.commitUpdatedAt();
    if (overlayEdited) ctx.markMutated();
    if (target?.deleted && generation !== undefined) recordUngroupIntent(doc, generation, start, ungroupedMembers);
    if (rootExit?.edge.deleted && decoMap.get(rootExit.id) === rootExit.entity) {
      recordRootExit(doc, rootExit.entity, rootExit.edge);
    }
  }, origin);
  commitUngroupAcks(doc, acknowledgements);

  return ctx.isMutated();
}

/**
 * Direct O(k) Yjs writer for field/visibility/scalar RoleHistoryPatch updates.
 * Falls back to applyRoleDiffToYDoc for structural (order/presence/membership) changes.
 */
export function applyRolePatchToYDoc(
  doc: Y.Doc,
  before: RoleDocument,
  after: RoleDocument,
  patch: RoleHistoryPatch,
  origin: unknown = LOCAL_YJS_ORIGIN
): boolean {
  const direct = tryApplyDirectRolePatchToYDoc(doc, before, after, patch, origin);
  if (direct !== null) return direct;
  return applyRoleDiffToYDoc(doc, before, after, origin);
}
