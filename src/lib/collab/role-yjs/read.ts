import { GROUP_LINEAGE, DEFERRED_UNGROUP, UNGROUP_INTENTS, hasActiveDeferredReveal, liveUngroupIntents, suppressDeferredMember } from '../ungroupIntent';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import { createDefaultRole } from '../../../mock/options';
import type {
  DecorationGroup,
  DecorationGroupMember,
  DecorationLayer,
  GenderCode,
  HeadLayerTransform,
  RoleDocument
} from '../../../types/role';
import { normalizeGroupsForRole } from '../../editor/groupTree';
import { compareOrderKeys } from '../fractionalIndex';
import { placementOverlay } from '../rolePlacementOverlay';
import { hasCompactPlacementMode, hasPlacementMode, placements } from '../rolePlacementSlots';
import {
  BODY_PARTS,
  type RoleRoots,
  type SnapshotSource,
  UNKNOWN_UPDATED_AT,
  asBoolean,
  asNumber,
  asString,
  getRoleYRoots,
  memberKey,
  parseMemberKey,
  rememberSource
} from './roots';

export function readHeadLayer(headMap: Y.Map<unknown> | undefined, fallback: HeadLayerTransform): HeadLayerTransform {
  if (!(headMap instanceof Y.Map)) return { ...fallback };
  return {
    x: asNumber(headMap.get('x'), fallback.x),
    y: asNumber(headMap.get('y'), fallback.y),
    scaleX: asNumber(headMap.get('scaleX'), fallback.scaleX),
    scaleY: asNumber(headMap.get('scaleY'), fallback.scaleY),
    rotation: asNumber(headMap.get('rotation'), fallback.rotation),
    visible: asBoolean(headMap.get('visible'), fallback.visible),
    opacity: asNumber(headMap.get('opacity'), fallback.opacity)
  };
}

export function readDecoration(id: string, map: Y.Map<unknown>, activeGenerations?: () => ReadonlySet<string>): DecorationLayer {
  return {
    id,
    code: asString(map.get('code'), ''),
    assetId: asString(map.get('assetId'), ''),
    name: asString(map.get('name'), ''),
    x: asNumber(map.get('x'), 0),
    y: asNumber(map.get('y'), 0),
    scaleX: asNumber(map.get('scaleX'), 1),
    scaleY: asNumber(map.get('scaleY'), 1),
    rotation: asNumber(map.get('rotation'), 0),
    visible: asBoolean(map.get('visible'), true) || hasActiveDeferredReveal(map, activeGenerations),
    opacity: asNumber(map.get('opacity'), 1)
  };
}

// Only shared within one synchronous projection read; never cache history
// across transactions, where an Undo/Redo can delete or restore an intent.
export function createDecorationReader(doc: Y.Doc) {
  const intentRoot = doc.share.get(UNGROUP_INTENTS);
  if (!intentRoot || (intentRoot instanceof Y.Array && intentRoot.length < 16)) return readDecoration;
  let generations: Set<string> | undefined;
  const activeGenerations = () => {
    generations ??= new Set([...liveUngroupIntents(doc)].map(intent => intent.generation));
    return generations;
  };
  return (id: string, map: Y.Map<unknown>) => readDecoration(id, map, activeGenerations);
}

function readGroup(id: string, map: Y.Map<unknown>, overlay?: Map<string, string>): DecorationGroup {
  const rawMembers = overlay ?? map.get('members');
  const memberEntries: Array<{ key: string; orderKey: string; member: DecorationGroupMember }> = [];
  if (rawMembers instanceof Map || rawMembers instanceof Y.Map) {
    rawMembers.forEach((value, key) => {
      const parsed = parseMemberKey(key);
      if (!parsed) return;
      memberEntries.push({
        key,
        orderKey: typeof value === 'string' ? value : '',
        member: parsed
      });
    });
  }
  memberEntries.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || compareOrderKeys(a.key, b.key));
  return {
    id,
    name: asString(map.get('name'), id),
    visible: asBoolean(map.get('visible'), true),
    members: memberEntries.map((entry) => entry.member)
  };
}

// Concurrent moves can leave multiple membership keys for a single child.
// Resolve them independently of display order, packet order and Y.Map iteration.
// Keep reads pure so loading a snapshot cannot generate a new sync update.
export function conflictingMemberships(
  doc: Y.Doc,
  groups: Y.Map<Y.Map<unknown>>,
  layers: Y.Map<Y.Map<unknown>>,
  head: Y.Map<unknown> | undefined,
  overlay?: Map<string, Map<string, string>>
) {
  const enabled = !overlay && hasPlacementMode(doc);
  const preferred = new Map<string, Set<string> | undefined>();
  const viable = new Map<string, boolean>();
  function viableParent(parent: string, target: string): boolean {
    const group = groups.get(parent);
    const members = group instanceof Y.Map && group.get('members');
    if (!(members instanceof Y.Map) || !members.has(target)) return false;
    const cached = viable.get(parent);
    if (cached !== undefined) return cached;
    let count = 0;
    for (const key of members.keys()) {
      const child = parseMemberKey(key);
      if (!child) continue;
      if (child.type === 'group' ? groups.has(child.id) && child.id !== parent
        : (child.id === HEAD_LAYER_ID || layers.has(child.id)) && ++count >= 2) {
        viable.set(parent, true);
        return true;
      }
    }
    viable.set(parent, false);
    return false;
  }

  function accepts(parent: string, key: string): boolean {
    if (!enabled) return true;
    if (!preferred.has(key)) {
      const member = parseMemberKey(key);
      const entity = member?.type === 'group' ? groups.get(member.id)
        : member?.id === HEAD_LAYER_ID ? head : member && layers.get(member.id);
      let winners: Set<string> | undefined;
      let sequence = 0;
      if (entity instanceof Y.Map) {
        for (const claim of placements(entity)) {
          if (claim.sequence < sequence || (claim.parent !== null && !viableParent(claim.parent, key))) continue;
          if (!winners || claim.sequence > sequence) {
            winners = new Set();
            sequence = claim.sequence;
          }
          // True concurrent explicit assignments have the same sequence.
          // Keep the existing deterministic, cycle-aware resolver for them.
          if (claim.parent !== null) winners.add(claim.parent);
        }
      }
      preferred.set(key, winners);
    }
    return preferred.get(key)?.has(parent) ?? true;
  }

  const owners = new Set<string>();
  const conflicts = new Map<string, Set<string>>();
  const valid = new Map<string, boolean>();
  const reject = (parent: string, key: string) => {
    if (!conflicts.has(parent)) conflicts.set(parent, new Set());
    conflicts.get(parent)!.add(key);
  };

  // Resolve children first. A valid nested group already has two descendants.
  // A singleton left by concurrent deletes must not reserve its last layer.
  type VisitFrame = { id: string; keys: string[]; next: number };
  const stack: VisitFrame[] = [];
  const push = (id: string) => {
    if (valid.has(id)) return;
    valid.set(id, false);
    const entry = groups.get(id);
    const members = overlay?.get(id) ?? (entry instanceof Y.Map && entry.get('members'));
    if (!(members instanceof Map || members instanceof Y.Map)) return;
    stack.push({ id, keys: [...members.keys()].sort(compareOrderKeys), next: 0 });
  };
  for (const root of [...groups.keys()].sort(compareOrderKeys)) {
    push(root);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      // Resolve every child first; marking an active frame false retains the
      // previous deterministic cycle behavior without recursive calls.
      if (frame.next < frame.keys.length) {
        const key = frame.keys[frame.next++];
        if (key.startsWith('g:') && accepts(frame.id, key)) push(key.slice(2));
        continue;
      }
      const accepted: string[] = [];
      let nested = false;
      for (const key of frame.keys) {
        const member = parseMemberKey(key);
        if (!member) continue;
        if (!accepts(frame.id, key)) {
          reject(frame.id, key);
          continue;
        }
        if (member.type === 'group') {
          if (!valid.get(member.id)) {
            reject(frame.id, key);
            continue;
          }
        } else if (member.id !== HEAD_LAYER_ID && !layers.has(member.id)) {
          reject(frame.id, key);
          continue;
        }
        if (owners.has(key)) {
          reject(frame.id, key);
          continue;
        }
        nested ||= member.type === 'group';
        accepted.push(key);
      }
      if (!nested && accepted.length < 2) {
        for (const key of accepted) reject(frame.id, key);
      } else {
        for (const key of accepted) owners.add(key);
        valid.set(frame.id, true);
      }
      stack.pop();
    }
  }
  return conflicts;
}

export function readMetadata(meta: Y.Map<unknown>) {
  const camp = asString(meta.get('camp'), 'skydow');
  const rawGender = meta.get('gender');
  const gender: GenderCode = rawGender === 'female' ? 'female' : 'male';
  const base = createDefaultRole(camp, gender);

  const parts = { ...base.parts };
  const partFrames = { ...base.partFrames };
  const partScales = { ...base.partScales };
  for (const part of BODY_PARTS) {
    parts[part] = asString(meta.get(`part.${part}`), base.parts[part]);
    partFrames[part] = asNumber(meta.get(`partFrame.${part}`), base.partFrames[part]);
    partScales[part] = asNumber(meta.get(`partScale.${part}`), base.partScales[part]);
  }

  const positionRangeRaw = meta.get('positionRange');
  const positionRange = typeof positionRangeRaw === 'number' && Number.isFinite(positionRangeRaw)
    ? positionRangeRaw
    : base.positionRange;

  return {
    name: asString(meta.get('name'), base.name),
    camp,
    gender,
    parts,
    partFrames,
    partScales,
    headLayer: readHeadLayer(meta.get('headLayer') as Y.Map<unknown> | undefined, base.headLayer),
    positionRange
  };
}

export function layerOrderKey(
  id: string,
  meta: Y.Map<unknown>,
  decorations: Y.Map<Y.Map<unknown>>
): string {
  if (id === HEAD_LAYER_ID) {
    const headMap = meta.get('headLayer');
    return headMap instanceof Y.Map && typeof headMap.get('orderKey') === 'string'
      ? (headMap.get('orderKey') as string)
      : 'V';
  }
  const entry = decorations.get(id);
  return entry instanceof Y.Map && typeof entry.get('orderKey') === 'string'
    ? (entry.get('orderKey') as string)
    : 'V';
}

export function yDocToRoleDocument(doc: Y.Doc): RoleDocument {
  return projectRoleDocument(doc);
}

export function readUpdatedAt(meta: Y.Map<unknown>, overlayTime = ''): string {
  const metadataTime = asString(meta.get('updatedAt'), UNKNOWN_UPDATED_AT);
  return overlayTime > metadataTime ? overlayTime : metadataTime;
}

type LayerProjection = Pick<RoleDocument, 'layerOrder' | 'decorations'>;

export function readOrderedLayers(
  decoMap: RoleRoots['decorations'], headMap: Y.Map<unknown> | undefined, readLayer: typeof readDecoration
): LayerProjection {
  const headOrderKey = headMap instanceof Y.Map && typeof headMap.get('orderKey') === 'string'
    ? (headMap.get('orderKey') as string)
    : 'V';

  const sortableLayers: Array<{ id: string; orderKey: string; deco: DecorationLayer | null }> = [
    { id: HEAD_LAYER_ID, orderKey: headOrderKey, deco: null }
  ];

  decoMap.forEach((entry, id) => {
    if (!(entry instanceof Y.Map) || id === HEAD_LAYER_ID) return;
    const orderKey = typeof entry.get('orderKey') === 'string' ? (entry.get('orderKey') as string) : 'V';
    sortableLayers.push({
      id,
      orderKey,
      deco: readLayer(id, entry)
    });
  });

  sortableLayers.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || compareOrderKeys(a.id, b.id));

  const layerOrder: string[] = [];
  const decorations: DecorationLayer[] = [];
  for (let i = 0; i < sortableLayers.length; i += 1) {
    const entry = sortableLayers[i];
    layerOrder.push(entry.id);
    if (entry.deco) decorations.push(entry.deco);
  }
  return { layerOrder, decorations };
}

// The full resolver is only needed if a projected forest
// could actually change: missing or multiply owned members, cycles, or
// groups with fewer than two descendant layers.
function groupsAlreadyCanonical(
  groups: DecorationGroup[], layers: LayerProjection, source?: Pick<RoleRoots['decorations'], 'get'>
): boolean {
  if (groups.length === 0) return true;
  // In sparse forests, looking up just the claimed members avoids building
  // a Set from every unrelated layer. Dense forests retain the original path.
  let sparse = false;
  if (source) {
    let count = 0;
    for (const group of groups) {
      count += group.members.length;
      if (count * 4 >= layers.layerOrder.length) break;
    }
    sparse = count * 4 < layers.layerOrder.length;
  }
  let unclaimedLayers: { delete(id: string): boolean };
  if (sparse && source) {
    const claimed = new Set<string>();
    unclaimedLayers = {
      delete(id) {
        if (claimed.has(id) || (id !== HEAD_LAYER_ID && !(source.get(id) instanceof Y.Map))) return false;
        claimed.add(id);
        return true;
      }
    };
  } else unclaimedLayers = new Set(layers.layerOrder);
  const byId = new Map(groups.map(group => [group.id, group]));
  const unclaimedGroups = new Set(byId.keys());
  const counts = new Map<string, number>();
  type CountFrame = { group: DecorationGroup; next: number; total: number };
  const stack: CountFrame[] = [];
  const push = (group: DecorationGroup) => {
    counts.set(group.id, 0);
    stack.push({ group, next: 0, total: 0 });
  };
  for (const group of groups) {
    const cached = counts.get(group.id);
    if (cached !== undefined) {
      if (cached < 2) return false;
      continue;
    }
    push(group);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.next >= frame.group.members.length) {
        if (frame.total < 2) return false;
        counts.set(frame.group.id, frame.total);
        stack.pop();
        if (stack.length) stack[stack.length - 1].total += frame.total;
        continue;
      }
      const { type, id } = frame.group.members[frame.next++];
      if (!id) return false;
      if (type === 'layer') {
        if (!unclaimedLayers.delete(id)) return false;
        frame.total++;
      } else {
        const child = byId.get(id);
        if (!child || !unclaimedGroups.delete(id)) return false;
        const childCount = counts.get(child.id);
        if (childCount === undefined) push(child);
        else {
          if (childCount < 2) return false;
          frame.total += childCount;
        }
      }
    }
  }
  return true;
}

export function projectRoleDocument(
  doc: Y.Doc,
  readLayer = createDecorationReader(doc),
  recordOverlayTime?: (time: string | undefined) => void,
  previous?: { layers: LayerProjection; sources?: SnapshotSource['layers'] }
): RoleDocument {
  const { meta, decorations: decoMap, groups: groupMap } = getRoleYRoots(doc);
  const headMap = meta.get('headLayer') as Y.Map<unknown> | undefined;
  const layers = previous?.layers ?? readOrderedLayers(decoMap, headMap, readLayer);
  const overlay = hasCompactPlacementMode(doc) ? placementOverlay(groupMap, decoMap, headMap) : undefined;
  recordOverlayTime?.(overlay?.timestamp);
  const sortableGroups: Array<{ id: string; orderKey: string; group: DecorationGroup }> = [];
  let intents: Set<string> | undefined;
  const dissolved = new Set<string>();
  groupMap.forEach((entry, id) => {
    if (!(entry instanceof Y.Map)) return;
    const original = entry.get(GROUP_LINEAGE);
    if (typeof original === 'string') {
      intents ??= new Set([...liveUngroupIntents(doc)].map(intent => intent.generation));
      if (intents.has(original)) {
        dissolved.add(id);
        return;
      }
    }
    const orderKey = typeof entry.get('orderKey') === 'string' ? (entry.get('orderKey') as string) : 'V';
    const group = readGroup(id, entry, overlay?.memberships.get(id));
    if (!overlay && typeof original === 'string') group.members = group.members.filter(member =>
      member.type !== 'layer' || !suppressDeferredMember(entry, memberKey(member), decoMap.get(member.id))
    );
    sortableGroups.push({id, orderKey, group});
  });
  sortableGroups.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || compareOrderKeys(a.id, b.id));
  const projectedGroups = sortableGroups.map((entry) => entry.group);
  if (dissolved.size) {
    const claimed = new Set(projectedGroups.flatMap(group => group.members.map(memberKey)));
    for (const group of projectedGroups) {
      group.members = group.members.flatMap(member => {
        if (member.type !== 'group' || !dissolved.has(member.id)) return [member];
        const hidden = groupMap.get(member.id);
        if (!hidden || hidden.get(DEFERRED_UNGROUP) !== true) return [];
        // A winning promotion may have been undone while another ungroup
        // still survives. Its latent children remain visible in the parent.
        return readGroup(member.id, hidden).members.filter(child => {
          const key = memberKey(child);
          if (child.type !== 'layer' || claimed.has(key) ||
              suppressDeferredMember(hidden, key, decoMap.get(child.id))) return false;
          claimed.add(key);
          return true;
        });
      });
    }
  }
  // A retained layer projection must be checked against its own sources.
  // Without a matching map (including malformed entries), use its exact order.
  const layerSource = previous
    ? previous.sources?.size === layers.decorations.length ? previous.sources : undefined
    : decoMap;
  const canonical = (!hasPlacementMode(doc) || (overlay !== undefined && !dissolved.size)) &&
    groupsAlreadyCanonical(projectedGroups, layers, layerSource);
  const conflicts = canonical ? undefined : conflictingMemberships(doc, groupMap, decoMap, headMap, overlay?.memberships);
  if (conflicts?.size) {
    for (const { group } of sortableGroups) {
      const keys = conflicts.get(group.id);
      if (keys) group.members = group.members.filter(member => !keys.has(memberKey(member)));
    }
  }

  const roleDraft: RoleDocument = {
    schemaVersion: 1,
    ...readMetadata(meta),
    ...layers,
    groups: projectedGroups,
    updatedAt: readUpdatedAt(meta, overlay?.timestamp)
  };

  return rememberSource(doc, meta, {
    ...roleDraft,
    // Compact placements have already materialized their winning edges. Skip
    // cloning the forest only when conflict resolution found nothing to remove
    // and the existing validator proves every projected membership is canonical.
    groups: canonical || (overlay && !conflicts?.size && groupsAlreadyCanonical(projectedGroups, layers, layerSource))
      ? projectedGroups : normalizeGroupsForRole(roleDraft)
  }, previous?.sources && { meta, layers: previous.sources, groups: new Map(groupMap.entries()) }, true);
}
