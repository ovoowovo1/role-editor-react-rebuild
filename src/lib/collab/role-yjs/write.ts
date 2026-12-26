import { explicitlyDraggedLayerId, explicitlyUngroupedId } from '../../editor/ungroupCommandIntent';
import { DEFERRED_UNGROUP, deferredPromotionIds, GROUP_LINEAGE, TRACK_MEMBERSHIP_ORIGIN, UNGROUP_INTENTS, commitUngroupAcks, groupGeneration, latestUngroupAcks, liveUngroupIntents, needsRootExit, recordRootExit, suppressDeferredMember, recordUngroupIntent, type UngroupAck } from '../ungroupIntent';
import { ORDER_MAINTENANCE_FIELD, ORDER_MAINTENANCE_ITEMS } from '../orderMaintenance';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import type {
  DecorationGroup,
  DecorationGroupMember,
  DecorationLayer,
  HeadLayerTransform,
  RoleDocument
} from '../../../types/role';
import { changedDecorationIndices } from '../../editor/decorationEdits';
import type { RoleHistoryPatch } from '../../editor/editorHistoryTypes';
import { isDirectYjsPatch } from '../../editor/editorRoleHistoryPatch';
import { normalizeLayerOrder } from '../../editor/layerOrdering';
import { MAX_DENSE_MEMBER_BATCH, generateKeyBetween } from '../fractionalIndex';
import { markGroupGeneration, placementOverlay, writeOverlayPlacement } from '../rolePlacementOverlay';
import { createLocalPlacementFrontier, hasCompactPlacementMode, hasPlacementMode, initializeRecreatedPlacement, setPlacement } from '../rolePlacementSlots';
import { localOrderUpdates, type CompactOrder } from './orderKeys';
import { conflictingMemberships } from './read';
import {
  BODY_PARTS,
  DECO_SCALAR_KEYS,
  HEAD_LAYER_SCALAR_KEYS,
  LOCAL_YJS_ORIGIN,
  ensureHeadLayerMap,
  isYDocInitialized,
  memberKey,
  parseMemberKey,
  rawGroupsExcludeLayers,
  rememberSource
} from './roots';
import {
  findSameOrderChangedDecorationIndices,
  tryApplySimpleLayerDiff
} from './simpleDiff';
import {
  beginYDocWriteContext,
  replaceYDocFromRole,
  writeDecorationMap,
  writeGroupMap,
  type ReadyWriteContext
} from './writeContext';

export { replaceYDocFromRole };

function sameMembers(a: readonly DecorationGroupMember[], b: readonly DecorationGroupMember[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].type !== b[i].type || a[i].id !== b[i].id) return false;
  }
  return true;
}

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
  const compactOrder: CompactOrder | undefined = !mayCompactMemberInsert ? undefined
    : added === 1 ? 'bounded'
      : !removed && added >= 2 && added <= MAX_DENSE_MEMBER_BATCH ? 'member-batch' : undefined;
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

function prepareMembershipWrite(
  doc: Y.Doc,
  ctx: ReadyWriteContext,
  after: RoleDocument,
  headMap: Y.Map<unknown>,
  beforeDecoById: ReadonlyMap<string, DecorationLayer> | undefined,
  beforeGroups: readonly DecorationGroup[],
  afterGroups: readonly DecorationGroup[],
  beforeGroupById: ReadonlyMap<string, DecorationGroup>,
  afterGroupById: ReadonlyMap<string, DecorationGroup>,
  validMembers: (group: DecorationGroup) => readonly DecorationGroupMember[]
) {
  const { decoMap, groupMap, staleGroup, staleLayer, markMutated } = ctx;
  // A concurrent layer deletion can leave its member key in a group.
  // Remove it before inserting a different layer with the same ID.
  const addedKeys = new Set<string>();
  if (beforeDecoById && groupMap.size) {
    for (const layer of after.decorations) {
      if (!beforeDecoById.has(layer.id) && !decoMap.has(layer.id)) {
        addedKeys.add(memberKey({ type: 'layer', id: layer.id }));
      }
    }
  }
  const removedGroup = beforeGroups.some(group =>
    !afterGroupById.has(group.id) && groupMap.has(group.id) && !staleGroup(group.id));
  const editingMembership = removedGroup || afterGroups.some(group => {
    if (staleGroup(group.id)) return false;
    const previous = beforeGroupById.get(group.id);
    return previous ? groupMap.has(group.id) && !sameMembers(validMembers(previous), validMembers(group)) : !groupMap.has(group.id);
  });
  const trackPlacements = hasPlacementMode(doc);
  const useOverlay = hasCompactPlacementMode(doc);
  const priorPlacement = useOverlay && editingMembership ? placementOverlay(groupMap, decoMap, headMap) : undefined;
  const changingGroups = priorPlacement ? new Set([...beforeGroups, ...afterGroups].filter(group => !staleGroup(group.id)).map(group => group.id)) : undefined;
  const rejectedPlacements = new Set<string>();
  if (priorPlacement && editingMembership) {
    for (const keys of conflictingMemberships(doc, groupMap, decoMap, headMap, priorPlacement.memberships).values()) {
      for (const key of keys) {
        const member = parseMemberKey(key);
        if (member && !(member.type === 'group' ? staleGroup(member.id) : staleLayer(member.id))) {
          rejectedPlacements.add(key);
        }
      }
    }
  }
  const entityFor = (member: DecorationGroupMember) => member.type === 'group' ? groupMap.get(member.id)
    : member.id === HEAD_LAYER_ID ? headMap : decoMap.get(member.id);
  type PlacementChange = { member: DecorationGroupMember; entity: Y.Map<unknown>;
    dest: string | null; previousEdge?: Y.Item; priorDestEdge?: Y.Item };
  const placementChanges: PlacementChange[] = [];
  function edgeFor(parent: string | null, key: string): Y.Item | undefined {
    const group = parent !== null && groupMap.get(parent);
    const members = group instanceof Y.Map && group.get('members');
    if (!(members instanceof Y.Map)) return;
    const edge = members._map.get(key);
    return edge && !edge.deleted ? edge : undefined;
  }
  let recreatedMembers: Map<string, Y.Map<unknown>> | undefined;
  function rememberRecreatedMember(map: Y.Map<Y.Map<unknown>>, member: DecorationGroupMember, entry: Y.Map<unknown>) {
    if (trackPlacements && map._map.get(member.id)?.deleted) {
      recreatedMembers ??= new Map();
      recreatedMembers.set(memberKey(member), entry);
    }
  }
  if (editingMembership && trackPlacements && !useOverlay) {
    const previousOwners = new Map<string, { member: DecorationGroupMember; parent: string }>();
    const afterOwners = new Map<string, { member: DecorationGroupMember; parent: string }>();
    for (const [list, owners] of [[beforeGroups, previousOwners], [afterGroups, afterOwners]] as const) {
      for (const group of list) {
        if (staleGroup(group.id)) continue;
        for (const member of validMembers(group)) owners.set(memberKey(member), { member, parent: group.id });
      }
    }
    for (const key of new Set([...previousOwners.keys(), ...afterOwners.keys()])) {
      const previous = previousOwners.get(key);
      const next = afterOwners.get(key);
      if (previous?.parent === next?.parent) continue;
      const member = (next ?? previous)!.member;
      const entity = entityFor(member);
      if (!(entity instanceof Y.Map)) continue;
      const dest = next?.parent ?? null;
      const previousEdge = edgeFor(previous?.parent ?? null, key);
      const priorDestEdge = edgeFor(dest, key);
      placementChanges.push({ member, entity, dest, previousEdge, priorDestEdge });
    }
  }
  if (!useOverlay && (editingMembership || addedKeys.size)) {
    for (const [parent, keys] of conflictingMemberships(doc, groupMap, decoMap, headMap)) {
      const members = groupMap.get(parent)?.get('members');
      if (members instanceof Y.Map) for (const key of keys) {
        if (!editingMembership && !addedKeys.has(key)) continue;
        members.delete(key);
        markMutated();
      }
    }
  }
  function commitPlacements(): boolean {
    const frontier = trackPlacements ? createLocalPlacementFrontier(doc) : undefined;
    for (const { member, entity, dest, previousEdge, priorDestEdge } of placementChanges) {
      if (entity !== entityFor(member)) continue;
      const destEdge = edgeFor(dest, memberKey(member));
      if (dest === null ? previousEdge?.deleted : destEdge !== undefined && destEdge !== priorDestEdge) {
        setPlacement(doc, entity, dest, undefined, frontier?.());
      }
    }
    if (!useOverlay && recreatedMembers) {
      // Offline inverses can restore an old member key after this transaction.
      // The new entity needs its own explicit placement, including at root.
      for (const group of afterGroups) {
        if (staleGroup(group.id)) continue;
        for (const member of group.members) {
          const key = memberKey(member);
          const entry = recreatedMembers.get(key);
          if (!entry || !edgeFor(group.id, key)) continue;
          initializeRecreatedPlacement(doc, entry, group.id, frontier);
          recreatedMembers.delete(key);
        }
      }
      for (const entry of recreatedMembers.values()) initializeRecreatedPlacement(doc, entry, null);
    }
    let overlayEdited = false;
    if (priorPlacement && changingGroups) {
      // A rejected edge (including the losing half of a cycle) may not be
      // in beforeGroups. Keep it among the candidates for explicit root.
      const mayNeedRoot = new Set(rejectedPlacements);
      for (const group of beforeGroups) {
        if (!changingGroups.has(group.id)) continue;
        const previous = validMembers(group);
        const next = afterGroupById.get(group.id);
        if (next && sameMembers(previous, validMembers(next))) continue;
        for (const member of previous) mayNeedRoot.add(memberKey(member));
      }
      for (const group of afterGroups) {
        if (!changingGroups.has(group.id)) continue;
        const members = validMembers(group);
        const beforeGroup = beforeGroupById.get(group.id);
        const previous = beforeGroup ? validMembers(beforeGroup) : [];
        const existing = priorPlacement.memberships.get(group.id) ?? new Map();
        // The local fractional-order planner returns no writes on the same
        // requested order. Avoid materializing its two key arrays in that case.
        const updates = sameMembers(previous, members)
          ? undefined : localOrderUpdates(previous.map(memberKey), members.map(memberKey), existing);
        if (!updates?.size && !rejectedPlacements.size && !recreatedMembers?.size && !mayNeedRoot.size) continue;
        for (const member of members) {
          const key = memberKey(member);
          mayNeedRoot.delete(key);
          const updatedOrder = updates?.get(key);
          if (updatedOrder === undefined && !recreatedMembers?.has(key) && !rejectedPlacements.has(key)) continue;
          const order = updatedOrder ?? existing.get(key);
          const entry = entityFor(member);
          if (!(entry instanceof Y.Map) || order === undefined) continue;
          if (recreatedMembers?.delete(key)) initializeRecreatedPlacement(doc, entry, null);
          writeOverlayPlacement(doc, entry, groupMap, group.id, order, after.updatedAt, frontier?.());
          overlayEdited = true;
        }
      }
      for (const key of mayNeedRoot) {
        const member = parseMemberKey(key);
        const entry = member && entityFor(member);
        if (!(entry instanceof Y.Map)) continue;
        writeOverlayPlacement(doc, entry, groupMap, null, null, after.updatedAt, frontier?.());
        overlayEdited = true;
      }
    }
    if (useOverlay && recreatedMembers) {
      // Even a locally group-free document can receive a peer's offline
      // restoration of an old group containing a layer with this same ID.
      for (const entity of recreatedMembers.values()) initializeRecreatedPlacement(doc, entity, null);
      overlayEdited ||= recreatedMembers.size > 0;
    }
    return overlayEdited;
  }
  return { useOverlay, trackPlacements, editingMembership, rememberRecreatedMember, commitPlacements };
}

type MembershipWrite = ReturnType<typeof prepareMembershipWrite>;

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
  const afterDecoById = beforeDecoById
    ? new Map(after.decorations.map((item) => [item.id, item] as const))
    : undefined;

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
    targetOrder.filter(id => !staleLayer(id)), currentLayerKeys, compactSingleOrder, id => maintenance.add(id)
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
    const old = maintenance.has(id) ? entry._map.get('orderKey') : undefined;
    entry.set('orderKey', newKey);
    const next = old && entry._map.get('orderKey');
    if (old && next) {
      const basis = entry.get(ORDER_MAINTENANCE_FIELD);
      const oldId = old.id.client + ':' + old.id.clock;
      const start = typeof basis === 'string' && basis.startsWith(oldId + '/') ? basis.slice(oldId.length + 1) : oldId;
      entry.set(ORDER_MAINTENANCE_FIELD, next.id.client + ':' + next.id.clock + '/' + start);
      const marker = entry._map.get(ORDER_MAINTENANCE_FIELD);
      if (marker) {
        let pairs = transaction.meta.get(ORDER_MAINTENANCE_ITEMS) as Array<readonly [Y.Item, Y.Item]> | undefined;
        if (!pairs) {
          pairs = [];
          transaction.meta.set(ORDER_MAINTENANCE_ITEMS, pairs);
        }
        pairs.push([next, marker]);
      }
    }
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
  if (beforeGroupById.size === beforeGroups.length && beforeGroups.length === afterGroups.length &&
      (beforeGroups === afterGroups || beforeGroups.every((group, i) => {
        const next = afterGroups[i];
        return group === next || (group.id === next.id && group.name === next.name &&
          group.visible === next.visible && sameMembers(group.members, next.members));
      }))) return;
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
    beforeGroups.map((g) => g.id).filter(id => !staleGroup(id)),
    afterGroups.map((g) => g.id).filter(id => !staleGroup(id)),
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
      if (entry.has(GROUP_LINEAGE)) for (const member of nextMembers) {
        const key = memberKey(member);
        if (member.type === 'layer' && suppressDeferredMember(entry, key, decoMap.get(member.id))) membersMap.delete(key);
      }
      if (syncGroupMembersMap(
        membersMap as Y.Map<string>, previousMembers, nextMembers, !hasPlacementMode(doc)
      )) ctx.markMutated();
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

// A pure deletion needs no new order keys, even when live keys have changed.
// Prove both snapshot orders are canonical and differ only by unclaimed IDs.
// Keep the full group writer: it can still have independent changes to apply.
function unclaimedDeletionIds(
  doc: Y.Doc,
  ctx: ReadyWriteContext,
  before: RoleDocument,
  after: RoleDocument
): string[] | undefined {
  if (!ctx.groupMap.size || !ctx.source || hasPlacementMode(doc)) return;
  const b = before.decorations;
  const a = after.decorations;
  const bo = before.layerOrder;
  const ao = after.layerOrder;
  const count = b.length - a.length;
  if (count < 1 || count > 64 || !Array.isArray(bo) || !Array.isArray(ao) ||
      bo.length !== b.length + 1 || ao.length !== a.length + 1) return;
  const ids: string[] = [];
  let ai = 0;
  while (ai < a.length && b[ai] === a[ai]) ai++;
  const canDelete = (id: string) => id !== HEAD_LAYER_ID && !ctx.staleLayer(id) && ctx.source?.layers.has(id) && ctx.decoMap.has(id);
  if (count === 1) {
    const id = b[ai].id;
    if (!canDelete(id)) return;
    for (let i = ai; i < a.length; i++) if (b[i + 1] !== a[i]) return;
    ids.push(id);
  } else {
    for (let i = ai; i < b.length; i++) {
      const layer = b[i];
      if (layer === a[ai]) {
        ai++;
        continue;
      }
      if (!canDelete(layer.id)) return;
      ids.push(layer.id);
      if (ids.length > count) return;
    }
    if (ids.length !== count || ai !== a.length) return;
  }
  const removed = count === 1 ? undefined : new Set(ids);
  if (!rawGroupsExcludeLayers(ctx.groupMap, count === 1 ? ids[0] : ids)) return;
  const seen = new Set<string>();
  let bi = 0;
  let oi = 0;
  let headSeen = false;
  for (const item of bo) {
    if (seen.has(item)) return;
    seen.add(item);
    if (item === HEAD_LAYER_ID) headSeen = true;
    else if (b[bi++]?.id !== item) return;
    if (removed ? !removed.has(item) : item !== ids[0]) {
      if (ao[oi] !== item) return;
      oi++;
    }
  }
  return headSeen && bi === b.length && oi === ao.length ? ids : undefined;
}

export function applyRoleDiffToYDoc(
  doc: Y.Doc,
  before: RoleDocument,
  after: RoleDocument,
  origin: unknown = LOCAL_YJS_ORIGIN
): boolean {
  const ctx = beginYDocWriteContext(doc, before, after, origin);
  if (!ctx.ready) return ctx.mutated;
  const { meta, decoMap, groupMap, source, staleLayer, staleGroup, write } = ctx;
  const explicitUngroup = explicitlyUngroupedId(after);
  const draggedLayer = explicitlyDraggedLayerId(after);
  const explicitMembers = explicitUngroup === undefined ? undefined
    : before.groups?.find(group => group.id === explicitUngroup)?.members;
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
  doc.transact((transaction) => {
    const transactionStart = Y.getState(doc.store, doc.clientID);
    const target = directLayerUngroup && explicitUngroup !== undefined && !staleGroup(explicitUngroup)
      ? groupMap.get(explicitUngroup)?._item : undefined;
    const generation = target ? groupGeneration(target) : undefined;
    const ungroupedMembers = target && explicitMembers ? explicitMembers.flatMap(member => {
      const entity = staleLayer(member.id) ? undefined : decoMap.get(member.id);
      return entity?._item ? [entity._item.id] : [];
    }) : [];
    const start = target ? Y.getState(doc.store, doc.clientID) : 0;
    const headMap = applyMetadataAndHeadDiff(ctx, before, after);

    if (before.decorations === after.decorations && before.layerOrder === after.layerOrder &&
        before.groups === after.groups) {
      ctx.commitUpdatedAt();
      return;
    }

    // Resolve conflicts against the document before deleting any layers.
    const beforeGroups = before.groups ?? [];
    const afterGroups = after.groups ?? [];
    const sameGroupsRef = beforeGroups === afterGroups;
    const beforeGroupById = new Map(beforeGroups.map((g) => [g.id, g] as const));
    const afterGroupById = sameGroupsRef ? beforeGroupById : new Map(afterGroups.map((g) => [g.id, g] as const));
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
    const validMembers = (group: DecorationGroup) => staleMembers.size
      ? group.members.filter(member => !staleMembers.has(memberKey(member))) : group.members;

    // Discard losing claims in the same undoable transaction as the edit.
    const deletedIds = unclaimedDeletionIds(doc, ctx, before, after);
    const beforeDecoById = deletedIds === undefined && before.decorations !== after.decorations
      ? new Map(before.decorations.map(item => [item.id, item] as const))
      : undefined;
    let rootExit: { id: string; edge: Y.Item; entity: Y.Map<unknown> } | undefined;
    if (draggedLayer && !hasPlacementMode(doc) && !staleLayer(draggedLayer)) {
      const entity = decoMap.get(draggedLayer);
      if (entity?._item && doc.share.has(UNGROUP_INTENTS)) {
        const key = memberKey({ type: 'layer', id: draggedLayer });
        const stillGrouped = afterGroups.some(group => validMembers(group).some(member => memberKey(member) === key));
        if (!stillGrouped) for (const group of beforeGroups) {
          if (staleGroup(group.id) || !validMembers(group).some(member => memberKey(member) === key)) continue;
          const map = groupMap.get(group.id)?.get('members');
          const edge = map instanceof Y.Map ? map._map.get(key) : undefined;
          if (edge && !edge.deleted && needsRootExit(doc, entity, edge)) {
            rootExit = { id: draggedLayer, edge, entity };
            break;
          }
        }
      }
    }
    // The logical parent may temporarily display children of a latent group
    // even if the winning physical promotion was already undone. A real move
    // away from that parent must also retire the underlying deferred claim.
    if (!hasPlacementMode(doc) && before.groups !== after.groups && groupMap.size > beforeGroups.length &&
        doc.share.has(UNGROUP_INTENTS)) {
      const active = new Set([...liveUngroupIntents(doc)].map(intent => intent.generation));
      if (active.size) for (const parent of beforeGroups) {
        if (staleGroup(parent.id)) continue;
        const next = afterGroupById.get(parent.id);
        const removed = new Set(validMembers(parent).filter(member => member.type === 'layer')
          .map(memberKey));
        if (next) for (const member of validMembers(next)) removed.delete(memberKey(member));
        if (!removed.size) continue;
        const rawParent = groupMap.get(parent.id)?.get('members');
        if (!(rawParent instanceof Y.Map)) continue;
        for (const key of rawParent.keys()) {
          if (!key.startsWith('g:')) continue;
          const hidden = groupMap.get(key.slice(2));
          const generation = hidden?.get(GROUP_LINEAGE);
          if (!hidden || hidden.get(DEFERRED_UNGROUP) !== true || typeof generation !== 'string' ||
              !active.has(generation)) continue;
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
    const membership = prepareMembershipWrite(
      doc, ctx, after, headMap, beforeDecoById,
      beforeGroups, afterGroups, beforeGroupById, afterGroupById, validMembers
    );

    if (membership.editingMembership && !membership.trackPlacements) {
      transaction.meta.set(TRACK_MEMBERSHIP_ORIGIN, true);
    }
    // An author creating an edge after receiving an explicit Ungroup cannot
    // be the unseen original reparent for that group. Retain one causal
    // floor per author and Ungroup, instead of a marker on each later root drop.
    // Ungroup itself cannot replay an unseen older transfer. Skip its
    // acknowledgement; retain conservative tracking on a later root drop.
    if (explicitUngroup === undefined && !membership.trackPlacements && membership.editingMembership &&
        doc.share.has(UNGROUP_INTENTS)) {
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
          if (entity?._item) newLayers.push(entity._item.id);
        }
      }
      acknowledgements = latestUngroupAcks(doc, newLayers, transactionStart);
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
        delta === 1 && before.groups === after.groups ? 'all'
          : delta >= 2 && delta <= 16 && before.groups === after.groups ? 'edge-batch'
          : delta === 0 && !membership.editingMembership ? 'move' : undefined;
      applyDecorationStructureDiff(ctx, before, beforeDecoById, after, headMap, membership, compactSingleOrder, transaction, recordEntry);
    }
    applyGroupStructureDiff(
      ctx,
      doc,
      membership,
      beforeGroups,
      afterGroups,
      beforeGroupById,
      afterGroupById,
      validMembers,
      recordEntry
    );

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
  if (!isYDocInitialized(doc)) {
    replaceYDocFromRole(doc, after, origin);
    return true;
  }
  if (!isDirectYjsPatch(patch)) {
    return applyRoleDiffToYDoc(doc, before, after, origin);
  }

  const ctx = beginYDocWriteContext(doc, before, after, origin);
  if (!ctx.ready) return ctx.mutated;
  const { meta, decoMap, groupMap, staleLayer, staleGroup, write, writePositionRange } = ctx;

  doc.transact(() => {
    if (patch.name) write(meta, 'name', patch.name.after);
    if (patch.camp) write(meta, 'camp', patch.camp.after);
    if (patch.gender) write(meta, 'gender', patch.gender.after);
    if (patch.positionRange) writePositionRange(patch.positionRange.after);

    if (patch.parts) {
      for (const part of BODY_PARTS) {
        if (patch.parts.before[part] !== patch.parts.after[part]) {
          write(meta, `part.${part}`, patch.parts.after[part]);
        }
      }
    }
    if (patch.partFrames) {
      for (const part of BODY_PARTS) {
        if (patch.partFrames.before[part] !== patch.partFrames.after[part]) {
          write(meta, `partFrame.${part}`, patch.partFrames.after[part]);
        }
      }
    }
    if (patch.partScales) {
      for (const part of BODY_PARTS) {
        if (patch.partScales.before[part] !== patch.partScales.after[part]) {
          write(meta, `partScale.${part}`, patch.partScales.after[part]);
        }
      }
    }

    const headKeys = Object.keys(patch.headLayer) as (keyof HeadLayerTransform)[];
    if (headKeys.length > 0) {
      const headMap = ensureHeadLayerMap(meta);
      for (const key of headKeys) {
        const change = patch.headLayer[key];
        if (change) write(headMap, key, change.after);
      }
    }

    for (const change of patch.decorations.fields) {
      const id = patch.idPool.ids[change.index];
      const entry = decoMap.get(id);
      if (!(entry instanceof Y.Map) || staleLayer(id)) continue;
      for (const key of Object.keys(change.after) as (keyof typeof change.after)[]) {
        write(entry, key, change.after[key]);
      }
    }

    const visibility = patch.decorations.visibility;
    if (visibility) {
      for (let i = 0; i < visibility.indices.length; i += 1) {
        const id = patch.idPool.ids[visibility.indices[i]];
        const entry = decoMap.get(id);
        if (!(entry instanceof Y.Map) || staleLayer(id)) continue;
        write(entry, 'visible', visibility.after[i] === 1);
      }
    }

    for (const change of patch.groups.fields) {
      const id = patch.idPool.ids[change.index];
      const entry = groupMap.get(id);
      if (!(entry instanceof Y.Map) || staleGroup(id)) continue;
      if (change.after.name !== undefined) write(entry, 'name', change.after.name);
      if (change.after.visible !== undefined) write(entry, 'visible', change.after.visible);
    }

    ctx.commitUpdatedAt();
  }, origin);

  return ctx.isMutated();
}
