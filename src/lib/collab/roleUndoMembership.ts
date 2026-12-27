import * as Y from 'yjs';
import { GROUP_LINEAGE, DEFERRED_UNGROUP, deferredVisibilityKey, recordDeferredVisibility, UNGROUP_INTENTS, stampDeferredGroupMembers, type UngroupIntent, groupGeneration, liveUngroupIntents, hasRootExit, isRootExitField, createHistoricalReplayFloorLookup, recordHistoricalReplay } from './ungroupIntent';
import { getRoleYRoots, yDocToRoleDocument } from './roleYjsSchema';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { hasPlacementMode, isPlacementSlot, parsePlacement, placements, type Placement } from './rolePlacementSlots';

type HistoryItem = Y.UndoManager['undoStack'][number];
type DeleteSet = HistoryItem['deletions'];

function visitItems(doc: Y.Doc, set: DeleteSet, visit: (item: Y.Item) => void): void {
  for (const [client, ranges] of set.clients) {
    const structs = doc.store.clients.get(client);
    if (!structs?.length) continue;
    const last = structs[structs.length - 1];
    for (const { clock, len } of ranges) {
      if (clock >= last.id.clock + last.length) continue;
      for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i].id.clock < clock + len; i++) {
        const item = structs[i];
        if (item instanceof Y.Item) visit(item);
      }
    }
  }
}

function memberKeyInGroups(item: Y.Item, groups: ReturnType<typeof getRoleYRoots>['groups']): string | undefined {
  const key = item.parentSub;
  if (!key || !(key.startsWith('l:') || key.startsWith('g:'))) return undefined;
  if (!(item.parent instanceof Y.Map) || item.parent._item?.parentSub !== 'members') return undefined;
  const group = item.parent._item.parent;
  return group instanceof Y.Map && group._item?.parent === groups ? key : undefined;
}

export function latestItem(doc: Y.Doc, item: Y.Item): Y.Item | undefined {
  while (item.redone) {
    const next = Y.getItem(doc.store, item.redone);
    if (!(next instanceof Y.Item)) return;
    item = next;
  }
  return item;
}

export function omitClocksFromDeleteSet(set: DeleteSet, omitted: ReadonlyMap<number, readonly number[]>): DeleteSet {
  const result = Y.createDeleteSet();
  for (const [client, ranges] of set.clients) {
    const rawClocks = omitted.get(client);
    if (!rawClocks?.length) {
      if (ranges.length) result.clients.set(client, ranges.map(({ clock, len }) => ({ clock, len })));
      continue;
    }
    const clocks = [...rawClocks].sort((a, b) => a - b);
    const kept: typeof ranges = [];
    for (const { clock, len } of ranges) {
      let lo = 0;
      let hi = clocks.length;
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (clocks[mid] < clock) lo = mid + 1;
        else hi = mid;
      }
      const end = clock + len;
      let start = clock;
      for (let i = lo; i < clocks.length && clocks[i] < end; i++) {
        const gone = clocks[i];
        if (gone < start) continue;
        if (gone > start) kept.push({ clock: start, len: gone - start });
        start = gone + 1;
      }
      if (start < end) kept.push({ clock: start, len: end - start });
    }
    if (kept.length) result.clients.set(client, kept);
  }
  return result;
}

function omitClocks(set: DeleteSet, omitted: Map<number, number[]>): DeleteSet {
  return omitClocksFromDeleteSet(set, omitted);
}

export type DissolvedSources = ReadonlyMap<string, string>;

export function removedGroupRoots(doc: Y.Doc, item: HistoryItem): Map<string, Y.Item> {
  const { groups } = getRoleYRoots(doc);
  const roots = new Map<string, Y.Item>();
  if (!groups.keys().next().done || doc.share.has(UNGROUP_INTENTS)) visitItems(doc, item.deletions, entry => {
    if (entry.parent === groups && entry.deleted && entry.parentSub) roots.set(entry.parentSub, entry);
  });
  return roots;
}

export function captureDissolvedSources(doc: Y.Doc, item: HistoryItem, roots: ReadonlyMap<string, Y.Item>): DissolvedSources | undefined {
  const { groups } = getRoleYRoots(doc);
  if (groups.keys().next().done && !roots.size) return;
  const sources = new Map<string, string>();
  visitItems(doc, item.deletions, entry => {
    const key = memberKeyInGroups(entry, groups);
    if (!key?.startsWith('l:')) return;
    const group = (entry.parent as Y.Map<unknown>)._item?.parent;
    const source = group instanceof Y.Map ? group._item : undefined;
    if (source?.parentSub && (!source.deleted || roots.get(source.parentSub) === source)) sources.set(key, groupGeneration(source));
  });
  if (!sources.size) return;
  const result = new Map<string,string>();
  visitItems(doc, item.insertions, entry => {
    const key = memberKeyInGroups(entry, groups);
    const gen = key && sources.get(key);
    if (key && gen && !Y.isDeleted(item.deletions, entry.id)) result.set(key, gen);
  });
  return result.size ? result : undefined;
}

export function remotelyDissolvedGroups(doc: Y.Doc, item: HistoryItem, roots: ReadonlyMap<string, Y.Item>) {
  if (!roots.size || !doc.share.has(UNGROUP_INTENTS)) return;
  const local = new Set<string>();
  const remote = new Set<string>();
  const intents = [...liveUngroupIntents(doc)];
  for (const {generation, marker} of intents) {
    (Y.isDeleted(item.insertions, marker) ? local : remote).add(generation);
  }
  const blocked = new Set<Y.Item>();
  const latent = new Set<string>();
  for (const entry of roots.values()) {
    const generation = groupGeneration(entry);
    if (!remote.has(generation)) continue;
    if (local.has(generation)) latent.add(generation);
    else blocked.add(entry);
  }
  return { blocked: blocked.size ? blocked : undefined, latent, explicit: local, intents };
}

export function stampRestoredGroups(doc: Y.Doc, roots: ReadonlyMap<string,Y.Item>, matching: ReadonlySet<string>, deferred?: ReadonlySet<string>, intents: readonly UngroupIntent[] = []) {
  const { groups } = getRoleYRoots(doc);
  doc.transact(() => {
    for (const entry of roots.values()) {
      const generation = groupGeneration(entry);
      if (!matching.has(generation)) continue;
      const restored = latestItem(doc, entry);
      if (!restored || restored === entry || restored.deleted) continue;
      const map = restored.content.getContent()[0];
      if (!(map instanceof Y.Map)) continue;
      if (!map.has(GROUP_LINEAGE)) map.set(GROUP_LINEAGE, generation);
      if (deferred?.has(generation)) {
        map.set(DEFERRED_UNGROUP, true);
        stampDeferredGroupMembers(map, groups.values(), intents.filter(intent => intent.generation === generation));
      }
    }
  }, null);
}

// Only a visibility value actually inserted by Undo may be replayed by
// the special structural Redo. A later peer write has a different edge.
export function recordDeferredVisibilityAfterUndo(doc: Y.Doc, inverse: HistoryItem, roots: ReadonlyMap<string, Y.Item>): void {
  const { groups, decorations } = getRoleYRoots(doc);
  const targets = [...roots.keys()].flatMap(id => {
    const group = groups.get(id);
    return group?.get(DEFERRED_UNGROUP) === true ? [group] : [];
  });
  if (!targets.length) return;
  const entries: Array<{ entity: Y.Map<unknown>; generation: string; restored: Y.Item }> = [];
  visitItems(doc, inverse.insertions, restored => {
    if (restored.parentSub !== 'visible' || !(restored.parent instanceof Y.Map) || restored.deleted ||
        restored.content.getContent()[0] !== false) return;
    const entity = restored.parent;
    const id = entity._item?.parentSub;
    if (!id || decorations.get(id) !== entity || restored !== entity._map.get('visible')) return;
    for (const group of targets) {
      const members = group.get('members');
      const generation = group.get(GROUP_LINEAGE);
      if (members instanceof Y.Map && members.has('l:' + id) && typeof generation === 'string') {
        const key = deferredVisibilityKey(generation, restored.id.client);
        if (entity.get(key) !== restored.id.clock) entries.push({ entity, generation, restored });
      }
    }
  });
  if (entries.length) doc.transact(() => {
    for (const { entity, generation, restored } of entries) recordDeferredVisibility(entity, generation, restored);
  }, null);
}

export function canReplayDeferredVisibility(group: Y.Map<unknown>, entity: Y.Map<unknown> | undefined): boolean {
  const current = entity?._map.get('visible');
  const generation = group.get(GROUP_LINEAGE);
  return !!current && !current.deleted && typeof generation === 'string' &&
    entity?.get(deferredVisibilityKey(generation, current.id.client)) === current.id.clock;
}

export type ShadowedMemberships = ReadonlyMap<Y.Item, ReadonlySet<Y.Item>>;

// Redo recreates the destination item; carry its original fallback edges,
// without accepting any later peer edits as a new fallback.
export function advanceShadowedMemberships(doc: Y.Doc, shadowed: ShadowedMemberships): ShadowedMemberships | undefined {
  const result = new Map<Y.Item, ReadonlySet<Y.Item>>();
  for (const [entry, edges] of shadowed) {
    const current = latestItem(doc, entry);
    if (current && !current.deleted) result.set(current, edges);
  }
  return result.size ? result : undefined;
}

// Record only the exact ancestor edges already present while the destination
// wins, and only if a peer removed the original source group.
export function captureShadowedMemberships(doc: Y.Doc, item: HistoryItem, blocked?: ReadonlySet<Y.Item>): ShadowedMemberships | undefined {
  if (!item.deletions.clients.size || !item.insertions.clients.size || hasPlacementMode(doc)) return;
  const { groups } = getRoleYRoots(doc);
  if (groups.keys().next().done) return;
  const orphaned = new Set<string>();
  visitItems(doc, item.deletions, entry => {
    const key = memberKeyInGroups(entry, groups);
    if (!key?.startsWith('l:')) return;
    const group = (entry.parent as Y.Map<unknown>)._item?.parent;
    const source = group instanceof Y.Map ? group._item : undefined;
    if (source?.deleted && (blocked?.has(source) || !Y.isDeleted(item.deletions, source.id))) orphaned.add(key);
  });
  if (!orphaned.size) return;

  const destinations = new Map<Y.Item, { key: string; parent: string }>();
  visitItems(doc, item.insertions, entry => {
    const key = memberKeyInGroups(entry, groups);
    if (!key || !orphaned.has(key)) return;
    const members = entry.parent as Y.Map<unknown>;
    const group = members._item?.parent;
    const parent = group instanceof Y.Map ? group._item?.parentSub : undefined;
    const live = members._map.get(key);
    if (!parent || !live || live.deleted || group !== groups.get(parent)) return;
    if (live === latestItem(doc, entry)) destinations.set(live, { key, parent });
  });
  if (!destinations.size) return;

  const projected = yDocToRoleDocument(doc).groups ?? [];
  const byId = new Map(projected.map(group => [group.id, group]));
  const parents = new Map<string, string>();
  for (const group of projected) {
    for (const member of group.members) if (member.type === 'group') parents.set(member.id, group.id);
  }
  const result = new Map<Y.Item, Set<Y.Item>>();
  const checkedParents = destinations.size >= 64 ? new Set<string>() : undefined;
  const memberIds = checkedParents ? new Map<string, Set<string>>() : undefined;
  for (const [entry, { key, parent }] of destinations) {
    const firstAncestor = parents.get(parent);
    if (!firstAncestor) continue;
    const group = byId.get(parent);
    if (!group) continue;
    const layerId = key.slice(2);
    let ids = memberIds?.get(parent);
    if (memberIds && checkedParents && group.members.length >= 64) {
      if (!ids && checkedParents.has(parent)) {
        ids = new Set<string>();
        for (const member of group.members) if (member.type === 'layer') ids.add(member.id);
        memberIds.set(parent, ids);
      }
      checkedParents.add(parent);
    }
    if (!(ids ? ids.has(layerId) : group.members.some(member => member.type === 'layer' && member.id === layerId))) continue;
    const edges = new Set<Y.Item>();
    for (let ancestor: string | undefined = firstAncestor; ancestor; ancestor = parents.get(ancestor)) {
      const members = groups.get(ancestor)?.get('members');
      const edge = members instanceof Y.Map ? members._map.get(key) : undefined;
      if (edge && !edge.deleted) edges.add(edge);
    }
    if (edges.size) result.set(entry, edges);
  }
  return result.size ? result : undefined;
}

function hasRootExitMarker(entity: Y.Map<unknown>): boolean {
  for (const key of entity.keys()) if (isRootExitField(key)) return true;
  return false;
}

// A reparent removes and adds keys in separate maps. Yjs Undo can restore
// the removal even if the insertion was superseded in another parent's map.
export function filterSupersededMembershipRestores(doc: Y.Doc, item: HistoryItem, shadowed?: ShadowedMemberships, blocked?: ReadonlySet<Y.Item>, sources?: DissolvedSources, latent?: ReadonlySet<string>, explicit?: ReadonlySet<string>): DeleteSet {
  const { groups, decorations, meta } = getRoleYRoots(doc);
  const versioned = hasPlacementMode(doc);
  // Y.Map.size traverses all live entries; this analysis is read-only.
  const groupCount = groups.size;
  if ((!groupCount && !blocked) || !item.deletions.clients.size) return item.deletions;
  const omitted = new Map<number, number[]>();
  function omit(entry: Y.Item) {
    const {client,clock}=entry.id;
    const clocks=omitted.get(client);
    if (clocks) clocks.push(clock); else omitted.set(client,[clock]);
  }
  if (blocked) for (const entry of blocked) omit(entry);
  const restoring = new Map<Y.Item, string>();
  const replayedUngroups = new Set<string>();
  const ungroupRoot = doc.share.get(UNGROUP_INTENTS);
  const reinstatedClaims = new Map<Y.Map<unknown>, Placement[]>();
  visitItems(doc, item.deletions, entry => {
    if (Y.isDeleted(item.insertions, entry.id)) return;
    const key = memberKeyInGroups(entry, groups);
    if (key) restoring.set(entry, key);
    if (entry.parent === ungroupRoot) {
      for (const value of entry.content.getContent()) {
        if (typeof value === 'string' && value.includes('/')) replayedUngroups.add(value.split('/',1)[0]);
      }
    }
    if (versioned && entry.parent instanceof Y.Map && isPlacementSlot(entry.parentSub)) {
      const claim = parsePlacement(entry.parentSub, entry.content.getContent()[0]);
      if (!claim) return;
      const existing = reinstatedClaims.get(entry.parent);
      if (existing) existing.push(claim);
      else reinstatedClaims.set(entry.parent, [claim]);
    }
  });
  if (!restoring.size) return omitted.size ? omitClocks(item.deletions, omitted) : item.deletions;
  const keys = new Set(restoring.values());

  const inserted = new Set<string>();
  const removing = new Set<Y.Item>();
  const removingSlots = new Set<Y.Item>();
  const intents = sources || explicit?.size ? [...liveUngroupIntents(doc)] : [];
  const generations = new Set(intents.map(intent => intent.generation));
  let intentsByGeneration: Map<string, UngroupIntent[]> | undefined;
  function matchingIntents(generation: string): readonly UngroupIntent[] {
    // Several restored members often share one historical generation.
    // Cache the filtered list only when needed, preserving ledger order.
    intentsByGeneration ??= new Map();
    let entries = intentsByGeneration.get(generation);
    if (!entries) {
      entries = intents.filter(intent => intent.generation === generation);
      intentsByGeneration.set(generation, entries);
    }
    return entries;
  }
  visitItems(doc, item.insertions, entry => {
    if (Y.isDeleted(item.deletions, entry.id)) return;
    const key = memberKeyInGroups(entry, groups);
    const slot = versioned && isPlacementSlot(entry.parentSub);
    if (!slot && (!key || !keys.has(key))) return;
    const live = latestItem(doc, entry);
    if (key) {
      const group = (entry.parent as Y.Map<unknown>)._item?.parent;
      const source = group instanceof Y.Map ? group._item : undefined;
      const generation = sources?.get(key);
      if (!source?.deleted || !live?.deleted || !generation || groupGeneration(source) !== generation || !generations.has(generation)) {
        inserted.add(key);
      }
    }
    if (live && !live.deleted) (slot ? removingSlots : removing).add(live);
  });

  const protectedEdges = new Map<string, Y.Item[]>();
  for (const group of groups.values()) {
    if (!(group instanceof Y.Map)) continue;
    const members = group.get('members');
    if (!(members instanceof Y.Map)) continue;
    const lineage = group.get(GROUP_LINEAGE);
    const replayHidesGroup = typeof lineage === 'string' && replayedUngroups.has(lineage);
    // Iterate the smaller set: previous membership deletions can leave many
    // tombstones in a large group's internal map.
    const candidates = keys.size <= members._map.size ? keys : members._map.keys();
    for (const key of candidates) {
      if (!keys.has(key)) continue;
      const current = members._map.get(key);
      if (!current || current.deleted) continue;
      if (removing.has(current)) inserted.delete(key);
      else if (!replayHidesGroup) {
        const edges = protectedEdges.get(key);
        if (edges) edges.push(current);
        else protectedEdges.set(key, [current]);
      }
    }
  }
  function winningClaimReinstated(entry: Y.Item, key: string): boolean {
    const id = key.slice(2);
    const entity = key.startsWith('g:') ? groups.get(id)
      : id === HEAD_LAYER_ID ? meta.get('headLayer') : decorations.get(id);
    if (!(entity instanceof Y.Map) || !(entry.parent instanceof Y.Map)) return false;
    const group = entry.parent._item?.parent;
    const parent = group instanceof Y.Map ? group._item?.parentSub : undefined;
    const claims = reinstatedClaims.get(entity);
    if (!claims || !parent) return false;
    const proposed = claims.find(claim => claim.parent === parent);
    if (!proposed) return false;
    return !placements(entity).some(current => {
      if (current.sequence >= proposed.sequence && current.parent !== parent) {
        const slot = entity._map.get(current.slot);
        if (slot && removingSlots.has(slot)) return false;
        const group = current.parent !== null && groups.get(current.parent);
        const owner = group instanceof Y.Map && group.get('members');
        return current.parent === null || (owner instanceof Y.Map && owner.has(key));
      }
      return false;
    });
  }

  for (const [entry, key] of restoring) {
    if (sources?.has(key)) {
      const entity = decorations.get(key.slice(2));
      const liveEntry = latestItem(doc, entry);
      if (entity instanceof Y.Map && (hasRootExit(entity, entry) || (liveEntry && hasRootExit(entity, liveEntry)))) {
        omit(entry);
        continue;
      }
    }
    // A missing destination can also mean the peer moved the item to root.
    const priorEdges = shadowed?.get(entry);
    const currentEdges = protectedEdges.get(key);
    // If the fallback was removed after Undo, the layer may have been
    // deliberately moved to root. Do not replay the older destination.
    const lostFallback = priorEdges && [...priorEdges].some(edge => !currentEdges?.includes(edge));
    const memberGroup = entry.parent instanceof Y.Map ? entry.parent._item?.parent : undefined;
    const original = memberGroup instanceof Y.Map && memberGroup._item ? groupGeneration(memberGroup._item) : undefined;
    const restoringLatent = original !== undefined && latent?.has(original);
    if (groupCount && original && explicit?.has(original) && key.startsWith('l:')) {
      const entity = decorations.get(key.slice(2));
      const sameGeneration = matchingIntents(original);
      // A root exit requires a marker on this exact layer incarnation.
      // Most layers have none; avoid scanning every unrelated group's history.
      let promotedEdgeExited = false;
      if (entity instanceof Y.Map && sameGeneration.length &&
          (groupCount < 16 || hasRootExitMarker(entity))) {
        for (const group of groups.values()) {
          if (!(group instanceof Y.Map) || group === memberGroup) continue;
          const members = group.get('members');
          if (!(members instanceof Y.Map)) continue;
          for (let edge = members._map.get(key); edge; edge = edge.left ?? undefined) {
            if (edge.parentSub !== key) break;
            if (edge.deleted && sameGeneration.some(intent => intent.marker.client === edge?.id.client &&
              edge.id.clock >= intent.start && edge.id.clock < intent.marker.clock) && hasRootExit(entity, edge)) {
              promotedEdgeExited = true;
              break;
            }
          }
          if (promotedEdgeExited) break;
        }
      }
      if (promotedEdgeExited) { omit(entry); continue; }
    }
    const generation = sources?.get(key) ?? (restoringLatent ? original : undefined);
    const hasNewOwner = currentEdges?.some(edge => priorEdges ? !priorEdges.has(edge) : !generation ||
      !matchingIntents(generation).some(intent => intent.marker.client === edge.id.client &&
        edge.id.clock >= intent.start && edge.id.clock < intent.marker.clock));
    if ((!lostFallback && !hasNewOwner && (restoringLatent || !inserted.has(key))) || winningClaimReinstated(entry, key)) continue;
    omit(entry);
  }
  return omitted.size ? omitClocks(item.deletions, omitted) : item.deletions;
}

// A redo can assign a fresh CRDT ID to a move originally authored before
// Ungroup. Mark that exception to the normal post-Ungroup write frontier.
export function recordHistoricalMembershipReplays(doc: Y.Doc, sources: DissolvedSources, item: HistoryItem): void {
  const { groups, decorations } = getRoleYRoots(doc);
  const historical: { entity: Y.Map<unknown>; edge: Y.Item }[] = [];
  const hasHistoricalReplayFloor = createHistoricalReplayFloorLookup(doc);
  visitItems(doc, item.deletions, original => {
    const key = memberKeyInGroups(original, groups);
    const generation = key && sources.get(key);
    if (!key || !generation) return;
    const edge = latestItem(doc, original);
    const entity = decorations.get(key.slice(2));
    if (edge && edge !== original && !edge.deleted && entity instanceof Y.Map && hasHistoricalReplayFloor(generation, edge.id)) {
      historical.push({ entity, edge });
    }
  });
  if (!historical.length) return;
  doc.transact(() => {
    for (const { entity, edge } of historical) recordHistoricalReplay(entity, edge);
  }, null);
}
