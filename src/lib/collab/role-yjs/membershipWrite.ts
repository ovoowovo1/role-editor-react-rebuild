import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import type { DecorationGroup, DecorationGroupMember, DecorationLayer, RoleDocument } from '../../../types/role';
import { placementOverlay, writeOverlayPlacement } from '../rolePlacementOverlay';
import { createLocalPlacementFrontier, hasCompactPlacementMode, hasPlacementMode, initializeRecreatedPlacement, setPlacement } from '../rolePlacementSlots';
import { yMapItem } from '../yjsInternals';
import { localOrderUpdates } from './orderKeys';
import { conflictingMemberships } from './read';
import { memberKey, parseMemberKey } from './roots';
import type { ReadyWriteContext } from './writeContext';

export function sameMembers(a: readonly DecorationGroupMember[], b: readonly DecorationGroupMember[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].type !== b[i].type || a[i].id !== b[i].id) return false;
  }
  return true;
}

export function prepareMembershipWrite(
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
  if (beforeDecoById && !groupMap.keys().next().done) {
    for (const layer of after.decorations) {
      if (!beforeDecoById.has(layer.id) && !decoMap.has(layer.id)) {
        addedKeys.add(memberKey({ type: 'layer', id: layer.id }));
      }
    }
  }
  const removedGroup = beforeGroups.some(group => !afterGroupById.has(group.id) && groupMap.has(group.id) && !staleGroup(group.id));
  const editingMembership =
    removedGroup ||
    afterGroups.some(group => {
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
  const entityFor = (member: DecorationGroupMember) =>
    member.type === 'group' ? groupMap.get(member.id) : member.id === HEAD_LAYER_ID ? headMap : decoMap.get(member.id);
  type PlacementChange = {
    member: DecorationGroupMember;
    entity: Y.Map<unknown>;
    dest: string | null;
    previousEdge?: Y.Item;
    priorDestEdge?: Y.Item;
  };
  const placementChanges: PlacementChange[] = [];
  function edgeFor(parent: string | null, key: string): Y.Item | undefined {
    const group = parent !== null && groupMap.get(parent);
    const members = group instanceof Y.Map && group.get('members');
    if (!(members instanceof Y.Map)) return;
    const edge = yMapItem(members, key);
    return edge && !edge.deleted ? edge : undefined;
  }
  let recreatedMembers: Map<string, Y.Map<unknown>> | undefined;
  function rememberRecreatedMember(map: Y.Map<Y.Map<unknown>>, member: DecorationGroupMember, entry: Y.Map<unknown>) {
    if (trackPlacements && yMapItem(map, member.id)?.deleted) {
      recreatedMembers ??= new Map();
      recreatedMembers.set(memberKey(member), entry);
    }
  }
  if (editingMembership && trackPlacements && !useOverlay) {
    const previousOwners = new Map<string, { member: DecorationGroupMember; parent: string }>();
    const afterOwners = new Map<string, { member: DecorationGroupMember; parent: string }>();
    for (const [list, owners] of [
      [beforeGroups, previousOwners],
      [afterGroups, afterOwners]
    ] as const) {
      for (const group of list) {
        if (staleGroup(group.id)) continue;
        for (const member of validMembers(group)) owners.set(memberKey(member), { member, parent: group.id });
      }
    }
    for (const key of new Set([...previousOwners.keys(), ...afterOwners.keys()])) {
      const previous = previousOwners.get(key);
      const next = afterOwners.get(key);
      if (previous?.parent === next?.parent) continue;
      const entry = next ?? previous;
      if (!entry) continue;
      const member = entry.member;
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
      if (members instanceof Y.Map)
        for (const key of keys) {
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
        const updates = sameMembers(previous, members) ? undefined : localOrderUpdates(previous.map(memberKey), members.map(memberKey), existing);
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

export type MembershipWrite = ReturnType<typeof prepareMembershipWrite>;
