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
import { hasCompactPlacementMode, hasPlacementMode } from '../rolePlacementSlots';
import { conflictingMemberships, groupsAlreadyCanonical, type LayerProjection } from './groupForest';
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

export { conflictingMemberships };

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
