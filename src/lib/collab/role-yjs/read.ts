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
import {
  BODY_PARTS,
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

export function readDecoration(id: string, map: Y.Map<unknown>): DecorationLayer {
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
    visible: asBoolean(map.get('visible'), true),
    opacity: asNumber(map.get('opacity'), 1)
  };
}

export function readGroup(id: string, map: Y.Map<unknown>): DecorationGroup {
  const rawMembers = map.get('members');
  const memberEntries: Array<{ key: string; orderKey: string; member: DecorationGroupMember }> = [];
  if (rawMembers instanceof Y.Map) {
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
export function conflictingMemberships(groups: Y.Map<Y.Map<unknown>>, layers: Y.Map<Y.Map<unknown>>) {
  const owners = new Set<string>();
  const conflicts = new Map<string, Set<string>>();
  const valid = new Map<string, boolean>();
  const reject = (parent: string, key: string) => {
    if (!conflicts.has(parent)) conflicts.set(parent, new Set());
    conflicts.get(parent)!.add(key);
  };

  // Resolve children first. A valid nested group already has two descendants.
  // A singleton left by concurrent deletes must not reserve its last layer.
  function visit(id: string): boolean {
    if (valid.has(id)) return valid.get(id)!;
    valid.set(id, false);
    const entry = groups.get(id);
    const members = entry instanceof Y.Map && entry.get('members');
    if (!(members instanceof Y.Map)) return false;
    const keys = [...members.keys()].sort(compareOrderKeys);
    // Visit all subtrees before claiming direct members. This prevents
    // an ancestor and its descendant from both taking the same child.
    for (const key of keys) {
      if (key.startsWith('g:')) visit(key.slice(2));
    }
    const accepted: string[] = [];
    let nested = false;
    for (const key of keys) {
      const member = parseMemberKey(key);
      if (!member) continue;
      if (member.type === 'group') {
        if (!valid.get(member.id)) {
          reject(id, key);
          continue;
        }
      } else if (member.id !== HEAD_LAYER_ID && !layers.has(member.id)) {
        reject(id, key);
        continue;
      }
      if (owners.has(key)) {
        reject(id, key);
        continue;
      }
      nested ||= member.type === 'group';
      accepted.push(key);
    }
    if (!nested && accepted.length < 2) {
      for (const key of accepted) reject(id, key);
      return false;
    }
    for (const key of accepted) owners.add(key);
    valid.set(id, true);
    return true;
  }
  for (const id of [...groups.keys()].sort(compareOrderKeys)) visit(id);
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

export function yDocToRoleDocument(
  doc: Y.Doc,
  decoCache?: WeakMap<object, DecorationLayer>
): RoleDocument {
  const { meta, decorations: decoMap, groups: groupMap } = getRoleYRoots(doc);
  const headMap = meta.get('headLayer') as Y.Map<unknown> | undefined;
  const headOrderKey = headMap instanceof Y.Map && typeof headMap.get('orderKey') === 'string'
    ? (headMap.get('orderKey') as string)
    : 'V';

  const sortableLayers: Array<{ id: string; orderKey: string; deco: DecorationLayer | null }> = [
    { id: HEAD_LAYER_ID, orderKey: headOrderKey, deco: null }
  ];

  decoMap.forEach((entry, id) => {
    if (!(entry instanceof Y.Map) || id === HEAD_LAYER_ID) return;
    const orderKey = typeof entry.get('orderKey') === 'string' ? (entry.get('orderKey') as string) : 'V';
    let deco = decoCache?.get(entry);
    if (!deco) {
      deco = readDecoration(id, entry);
      decoCache?.set(entry, deco);
    }
    sortableLayers.push({
      id,
      orderKey,
      deco
    });
  });

  sortableLayers.sort((a, b) =>
    a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  );

  const layerOrder: string[] = [];
  const decorations: DecorationLayer[] = [];
  for (let i = 0; i < sortableLayers.length; i += 1) {
    const entry = sortableLayers[i];
    layerOrder.push(entry.id);
    if (entry.deco) decorations.push(entry.deco);
  }

  let groups: DecorationGroup[] = [];
  if (groupMap.size) {
    const sortableGroups: Array<{ id: string; orderKey: string; group: DecorationGroup }> = [];
    groupMap.forEach((entry, id) => {
      if (!(entry instanceof Y.Map)) return;
      const orderKey = typeof entry.get('orderKey') === 'string' ? (entry.get('orderKey') as string) : 'V';
      sortableGroups.push({
        id,
        orderKey,
        group: readGroup(id, entry)
      });
    });
    sortableGroups.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || compareOrderKeys(a.id, b.id));
    const conflicts = conflictingMemberships(groupMap, decoMap);
    if (conflicts.size) {
      for (const { group } of sortableGroups) {
        const keys = conflicts.get(group.id);
        if (keys) group.members = group.members.filter(member => !keys.has(memberKey(member)));
      }
    }
    groups = sortableGroups.map((entry) => entry.group);
  }

  const roleDraft: RoleDocument = {
    schemaVersion: 1,
    ...readMetadata(meta),
    layerOrder,
    decorations,
    groups,
    updatedAt: asString(meta.get('updatedAt'), UNKNOWN_UPDATED_AT)
  };

  return rememberSource(doc, meta, groupMap.size ? {
    ...roleDraft,
    groups: normalizeGroupsForRole(roleDraft)
  } : roleDraft);
}
