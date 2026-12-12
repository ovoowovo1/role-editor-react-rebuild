import { changedDecorationIndices, rememberDecorationTransforms } from '../editor/decorationEdits';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { createDefaultRole } from '../../mock/options';
import type {
  BodyPartTab,
  DecorationGroup,
  DecorationGroupMember,
  DecorationLayer,
  GenderCode,
  HeadLayerTransform,
  RoleDocument
} from '../../types/role';
import { normalizeGroupsForRole } from '../editor/groupTree';
import { normalizeLayerOrder } from '../editor/layerOrdering';
import { compareOrderKeys, generateKeyBetween, generateNKeysBetween } from './fractionalIndex';

export const Y_ROOT_META = 'meta';
export const Y_ROOT_DECOS = 'decorations';
export const Y_ROOT_GROUPS = 'groups';
export const LOCAL_YJS_ORIGIN = 'local-editor';

const BODY_PARTS: readonly BodyPartTab[] = ['head', 'hand', 'foot', 'cape'];
const TRANSFORM_KEYS = new Set(['x', 'y', 'rotation', 'scaleX', 'scaleY']);
const HEAD_LAYER_SCALAR_KEYS = ['x', 'y', 'scaleX', 'scaleY', 'rotation', 'visible', 'opacity'] as const;
const DECO_SCALAR_KEYS = [
  'code',
  'assetId',
  'name',
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotation',
  'visible',
  'opacity'
] as const;

export function getRoleYRoots(doc: Y.Doc): {
  meta: Y.Map<unknown>;
  decorations: Y.Map<Y.Map<unknown>>;
  groups: Y.Map<Y.Map<unknown>>;
} {
  return {
    meta: doc.getMap<unknown>(Y_ROOT_META),
    decorations: doc.getMap<Y.Map<unknown>>(Y_ROOT_DECOS),
    groups: doc.getMap<Y.Map<unknown>>(Y_ROOT_GROUPS)
  };
}

export function isYDocInitialized(doc: Y.Doc): boolean {
  return doc.getMap<unknown>(Y_ROOT_META).has('schemaVersion');
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function memberKey(member: DecorationGroupMember): string {
  return member.type === 'group' ? `g:${member.id}` : `l:${member.id}`;
}

function parseMemberKey(key: string): DecorationGroupMember | null {
  if (key.startsWith('g:')) return { type: 'group', id: key.slice(2) };
  if (key.startsWith('l:')) return { type: 'layer', id: key.slice(2) };
  return null;
}

function ensureHeadLayerMap(meta: Y.Map<unknown>): Y.Map<unknown> {
  const existing = meta.get('headLayer');
  if (existing instanceof Y.Map) return existing;
  const created = new Y.Map<unknown>();
  meta.set('headLayer', created);
  return created;
}

function readHeadLayer(headMap: Y.Map<unknown> | undefined, fallback: HeadLayerTransform): HeadLayerTransform {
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

function readDecoration(id: string, map: Y.Map<unknown>): DecorationLayer {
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

function readGroup(id: string, map: Y.Map<unknown>): DecorationGroup {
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

function readMetadata(meta: Y.Map<unknown>) {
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

export function yDocToRoleDocument(doc: Y.Doc): RoleDocument {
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
    sortableLayers.push({
      id,
      orderKey,
      deco: readDecoration(id, entry)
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

  const roleDraft: RoleDocument = {
    schemaVersion: 1,
    ...readMetadata(meta),
    layerOrder,
    decorations,
    groups: sortableGroups.map((entry) => entry.group),
    updatedAt: asString(meta.get('updatedAt'), new Date().toISOString())
  };

  return {
    ...roleDraft,
    groups: normalizeGroupsForRole(roleDraft)
  };
}

// Keep the last canonical projection separate from transient UI state.
// Only structural changes invalidate the layer index.
export function createRoleProjection(doc: Y.Doc) {
  const { meta, decorations } = getRoleYRoots(doc);
  let current: RoleDocument | undefined;
  let positions = new WeakMap<object, number>();
  const pending = new Set<number>();
  let onlyTransforms = true;
  let metadataDirty = false;
  let nameDirty = false;

  function observe(transaction: Y.Transaction) {
    if (!current) return;
    for (const [type, keys] of transaction.changed) {
      if (Object.is(type, meta) && !keys.has('headLayer')) {
        for (const key of keys) {
          if (key === 'name') nameDirty = true;
          else if (key !== 'updatedAt') metadataDirty = true;
        }
        continue;
      }
      if (Object.is(type, meta.get('headLayer')) && !keys.has('orderKey')) {
        metadataDirty = true;
        continue;
      }
      const index = positions.get(type);
      if (index === undefined || keys.has('orderKey')) {
        current = undefined;
        pending.clear();
        onlyTransforms = true;
        return;
      }
      pending.add(index);
      if (onlyTransforms) onlyTransforms = [...keys].every(key => key !== null && TRANSFORM_KEYS.has(key));
    }
  }

  function read(): RoleDocument {
    if (!current) {
      nameDirty = metadataDirty = false;
      current = yDocToRoleDocument(doc);
      positions = new WeakMap();
      current.decorations.forEach((layer, i) => {
        const entry = decorations.get(layer.id);
        if (entry) positions.set(entry, i);
      });
      return current;
    }
    if (metadataDirty) {
      current = { ...current, ...readMetadata(meta) };
    } else if (nameDirty) {
      const name = meta.get('name');
      current = { ...current, name: typeof name === 'string' ? name : readMetadata(meta).name };
    }
    nameDirty = metadataDirty = false;
    const items = pending.size ? current.decorations.slice() : current.decorations;
    for (const i of pending) {
      const id = items[i].id;
      items[i] = readDecoration(id, decorations.get(id)!);
    }
    if (onlyTransforms && pending.size) rememberDecorationTransforms(current.decorations, items, [...pending]);
    pending.clear();
    onlyTransforms = true;
    current = { ...current, decorations: items, updatedAt: asString(meta.get('updatedAt'), current.updatedAt) };
    return current;
  }

  doc.on('afterTransaction', observe);
  return read;
}

function writeDecorationMap(target: Y.Map<unknown>, deco: DecorationLayer, orderKey: string): void {
  for (const key of DECO_SCALAR_KEYS) {
    target.set(key, deco[key]);
  }
  target.set('orderKey', orderKey);
}

function writeGroupMap(target: Y.Map<unknown>, group: DecorationGroup, orderKey: string): void {
  target.set('name', group.name);
  target.set('visible', group.visible);
  target.set('orderKey', orderKey);
  const membersMap = new Y.Map<string>();
  const memberKeys = generateNKeysBetween(null, null, group.members.length);
  for (let i = 0; i < group.members.length; i += 1) {
    membersMap.set(memberKey(group.members[i]), memberKeys[i]);
  }
  target.set('members', membersMap);
}

export function replaceYDocFromRole(doc: Y.Doc, role: RoleDocument, origin: unknown = LOCAL_YJS_ORIGIN): void {
  const { meta, decorations: decoMap, groups: groupMap } = getRoleYRoots(doc);
  const canonicalOrder = normalizeLayerOrder(role.layerOrder, role.decorations);
  const layerKeys = generateNKeysBetween(null, null, canonicalOrder.length);
  const orderKeyById = new Map<string, string>();
  for (let i = 0; i < canonicalOrder.length; i += 1) {
    orderKeyById.set(canonicalOrder[i], layerKeys[i]);
  }

  doc.transact(() => {
    meta.set('schemaVersion', role.schemaVersion);
    meta.set('name', role.name);
    meta.set('camp', role.camp);
    meta.set('gender', role.gender);
    if (role.positionRange !== undefined) meta.set('positionRange', role.positionRange);
    else meta.delete('positionRange');
    meta.set('updatedAt', role.updatedAt);

    for (const part of BODY_PARTS) {
      meta.set(`part.${part}`, role.parts[part]);
      meta.set(`partFrame.${part}`, role.partFrames[part]);
      meta.set(`partScale.${part}`, role.partScales[part]);
    }

    const headMap = ensureHeadLayerMap(meta);
    for (const key of HEAD_LAYER_SCALAR_KEYS) {
      headMap.set(key, role.headLayer[key]);
    }
    headMap.set('orderKey', orderKeyById.get(HEAD_LAYER_ID) ?? generateKeyBetween(null, null));

    const nextDecoIds = new Set(role.decorations.map((item) => item.id));
    for (const existingId of Array.from(decoMap.keys())) {
      if (!nextDecoIds.has(existingId)) decoMap.delete(existingId);
    }
    for (const deco of role.decorations) {
      const entry = new Y.Map<unknown>();
      writeDecorationMap(entry, deco, orderKeyById.get(deco.id) ?? generateKeyBetween(null, null));
      decoMap.set(deco.id, entry);
    }

    const groups = role.groups ?? [];
    const nextGroupIds = new Set(groups.map((item) => item.id));
    for (const existingId of Array.from(groupMap.keys())) {
      if (!nextGroupIds.has(existingId)) groupMap.delete(existingId);
    }
    const groupKeys = generateNKeysBetween(null, null, groups.length);
    for (let i = 0; i < groups.length; i += 1) {
      const entry = new Y.Map<unknown>();
      writeGroupMap(entry, groups[i], groupKeys[i]);
      groupMap.set(groups[i].id, entry);
    }
  }, origin);
}

// A longest increasing subsequence of original positions identifies the
// entries that stayed put in the local edit, independent of remote moves.
function computeAnchorIndices(targetOrder: string[], original: Map<string, number>): Set<number> {
  const candidates: Array<{ targetIndex: number; rank: number }> = [];
  targetOrder.forEach((id, targetIndex) => {
    const rank = original.get(id);
    if (rank !== undefined) candidates.push({ targetIndex, rank });
  });
  if (!candidates.length) return new Set();

  const tailIndices: number[] = [];
  const prevIndex = new Int32Array(candidates.length).fill(-1);

  for (let i = 0; i < candidates.length; i += 1) {
    let lo = 0;
    let hi = tailIndices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candidates[tailIndices[mid]].rank < candidates[i].rank) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevIndex[i] = tailIndices[lo - 1];
    tailIndices[lo] = i;
  }

  const anchors = new Set<number>();
  let cursor = tailIndices[tailIndices.length - 1];
  while (cursor !== undefined && cursor >= 0) {
    anchors.add(candidates[cursor].targetIndex);
    cursor = prevIndex[cursor];
  }
  return anchors;
}

/**
 * Computes minimal orderKey assignments for `targetOrder` given existing keys.
 * Returns a Map of ONLY the IDs whose `orderKey` must be written/updated.
 */
function computeMinimalOrderKeyUpdates(
  targetOrder: readonly string[],
  currentKeyById: ReadonlyMap<string, string>
): Map<string, string> {
  const updates = new Map<string, string>();
  if (!targetOrder.length) return updates;

  let index = 0;
  while (index < targetOrder.length) {
    if (currentKeyById.has(targetOrder[index])) {
      index++;
      continue;
    }
    const start = index;
    while (index < targetOrder.length && !currentKeyById.has(targetOrder[index])) index++;
    const left = start ? currentKeyById.get(targetOrder[start - 1])! : null;
    let right = currentKeyById.get(targetOrder[index]) ?? null;
    // Concurrent inserts can share a key. Split only the tied run on the
    // right, leaving unrelated anchors (and their undo history) untouched.
    while (left !== null && right === left) {
      index++;
      while (index < targetOrder.length && !currentKeyById.has(targetOrder[index])) index++;
      right = currentKeyById.get(targetOrder[index]) ?? null;
    }
    const keys = generateNKeysBetween(left, right, index - start);
    keys.forEach((key, i) => updates.set(targetOrder[start + i], key));
  }
  return updates;
}

// Only a local insertion or move needs new keys. Stale snapshots can still
// contain remote deletions and an obsolete order for the surviving entries.
function localOrderUpdates(before: string[], after: string[], current: Map<string, string>) {
  if (before.length === after.length && before.every((id, i) => id === after[i])) return new Map<string, string>();
  const previous = new Set(before);
  const target = after.filter(id => current.has(id) || !previous.has(id));
  const retained = new Set(target);
  const original = before.filter(id => retained.has(id));
  if (original.length === target.length && original.every((id, i) => id === target[i])) {
    return new Map<string, string>();
  }
  const ranks = new Map(original.map((id, i) => [id, i]));
  const anchors = computeAnchorIndices(target, ranks);
  const fixed = new Map(current);
  const afterAnchor = new Map<string, string[]>();
  const prefix: string[] = [];
  let run = prefix;
  let first: string | undefined;
  target.forEach((id, i) => {
    if (anchors.has(i)) {
      first ??= id;
      run = [];
      afterAnchor.set(id, run);
    } else {
      fixed.delete(id);
      run.push(id);
    }
  });

  // Keep current order, including remote additions. Insert each changed run
  // after its predecessor, or before its successor when it has no predecessor.
  const ordered = [...fixed.keys()].sort((a, b) =>
    compareOrderKeys(fixed.get(a)!, fixed.get(b)!) || compareOrderKeys(a, b));
  const merged: string[] = [];
  for (const id of ordered) {
    if (id === first) merged.push(...prefix);
    merged.push(id);
    const suffix = afterAnchor.get(id);
    if (suffix) merged.push(...suffix);
  }
  if (first === undefined) merged.push(...prefix);
  return computeMinimalOrderKeyUpdates(merged, fixed);
}

function sameMembers(a: readonly DecorationGroupMember[], b: readonly DecorationGroupMember[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].type !== b[i].type || a[i].id !== b[i].id) return false;
  }
  return true;
}

function syncGroupMembersMap(membersMap: Y.Map<string>, previousMembers: readonly DecorationGroupMember[], nextMembers: readonly DecorationGroupMember[]): void {
  const currentKeys = new Map<string, string>();
  membersMap.forEach((value, key) => {
    if (typeof value === 'string') currentKeys.set(key, value);
  });

  const targetKeys = nextMembers.map(memberKey);
  const targetSet = new Set(targetKeys);
  const previous = previousMembers.map(memberKey);
  for (const key of previous) {
    if (!targetSet.has(key) && currentKeys.delete(key)) membersMap.delete(key);
  }
  const updates = localOrderUpdates(previous, targetKeys, currentKeys);
  updates.forEach((orderKey, key) => {
    membersMap.set(key, orderKey);
  });
}

export function applyRoleDiffToYDoc(
  doc: Y.Doc,
  before: RoleDocument,
  after: RoleDocument,
  origin: unknown = LOCAL_YJS_ORIGIN
): boolean {
  if (!isYDocInitialized(doc)) {
    replaceYDocFromRole(doc, after, origin);
    return true;
  }

  const { meta, decorations: decoMap, groups: groupMap } = getRoleYRoots(doc);
  let mutated = false;

  const indices = changedDecorationIndices(before, after);
  if (indices) {
    doc.transact(() => {
      for (const index of indices) {
        const prev = before.decorations[index];
        const next = after.decorations[index];
        const entry = decoMap.get(next.id);
        // A concurrent deletion must not be undone by a stale transform.
        if (!(entry instanceof Y.Map)) continue;
        for (const key of DECO_SCALAR_KEYS) {
          if (prev[key] === next[key]) continue;
          entry.set(key, next[key]);
          mutated = true;
        }
      }
      if (mutated) meta.set('updatedAt', after.updatedAt);
    }, origin);
    return mutated;
  }

  doc.transact(() => {
    if (before.name !== after.name) {
      meta.set('name', after.name);
      mutated = true;
    }
    if (before.camp !== after.camp) {
      meta.set('camp', after.camp);
      mutated = true;
    }
    if (before.gender !== after.gender) {
      meta.set('gender', after.gender);
      mutated = true;
    }
    if (before.positionRange !== after.positionRange) {
      if (after.positionRange !== undefined) meta.set('positionRange', after.positionRange);
      else meta.delete('positionRange');
      mutated = true;
    }

    for (const part of BODY_PARTS) {
      if (before.parts[part] !== after.parts[part]) {
        meta.set(`part.${part}`, after.parts[part]);
        mutated = true;
      }
      if (before.partFrames[part] !== after.partFrames[part]) {
        meta.set(`partFrame.${part}`, after.partFrames[part]);
        mutated = true;
      }
      if (before.partScales[part] !== after.partScales[part]) {
        meta.set(`partScale.${part}`, after.partScales[part]);
        mutated = true;
      }
    }

    const headMap = ensureHeadLayerMap(meta);
    for (const key of HEAD_LAYER_SCALAR_KEYS) {
      if (before.headLayer[key] !== after.headLayer[key]) {
        headMap.set(key, after.headLayer[key]);
        mutated = true;
      }
    }

    if (before.decorations === after.decorations && before.layerOrder === after.layerOrder &&
        before.groups === after.groups) {
      if (mutated) meta.set('updatedAt', after.updatedAt);
      return;
    }

    // Decorations diff (field updates + adds + deletes)
    const beforeDecoById = new Map(before.decorations.map((item) => [item.id, item] as const));
    const afterDecoById = new Map(after.decorations.map((item) => [item.id, item] as const));

    for (const id of beforeDecoById.keys()) {
      if (!afterDecoById.has(id) && decoMap.has(id)) {
        decoMap.delete(id);
        mutated = true;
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

    const targetOrder = normalizeLayerOrder(after.layerOrder, after.decorations);
    const orderUpdates = localOrderUpdates(
      normalizeLayerOrder(before.layerOrder, before.decorations), targetOrder, currentLayerKeys
    );

    for (const [id, afterDeco] of afterDecoById) {
      const beforeDeco = beforeDecoById.get(id);
      let entry = decoMap.get(id);
      if (!beforeDeco) {
        entry = new Y.Map<unknown>();
        writeDecorationMap(entry, afterDeco, orderUpdates.get(id) ?? currentLayerKeys.get(id) ?? generateKeyBetween(null, null));
        decoMap.set(id, entry);
        orderUpdates.delete(id);
        mutated = true;
        continue;
      }

      if (!(entry instanceof Y.Map)) continue;
      if (beforeDeco !== afterDeco) {
        for (const key of DECO_SCALAR_KEYS) {
          if (beforeDeco[key] !== afterDeco[key]) {
            entry.set(key, afterDeco[key]);
            mutated = true;
          }
        }
      }
    }

    orderUpdates.forEach((newKey, id) => {
      if (id === HEAD_LAYER_ID) {
        if (headMap.get('orderKey') !== newKey) {
          headMap.set('orderKey', newKey);
          mutated = true;
        }
        return;
      }
      const entry = decoMap.get(id);
      if (entry instanceof Y.Map && entry.get('orderKey') !== newKey) {
        entry.set('orderKey', newKey);
        mutated = true;
      }
    });

    // Groups diff
    const beforeGroups = before.groups ?? [];
    const afterGroups = after.groups ?? [];
    const beforeGroupById = new Map(beforeGroups.map((g) => [g.id, g] as const));
    const afterGroupById = new Map(afterGroups.map((g) => [g.id, g] as const));

    for (const id of beforeGroupById.keys()) {
      if (!afterGroupById.has(id) && groupMap.has(id)) {
        groupMap.delete(id);
        mutated = true;
      }
    }

    const currentGroupKeys = new Map<string, string>();
    groupMap.forEach((entry, id) => {
      if (entry instanceof Y.Map && typeof entry.get('orderKey') === 'string') {
        currentGroupKeys.set(id, entry.get('orderKey') as string);
      }
    });
    const groupOrderUpdates = localOrderUpdates(
      beforeGroups.map((g) => g.id),
      afterGroups.map((g) => g.id),
      currentGroupKeys
    );

    for (const afterGroup of afterGroups) {
      const beforeGroup = beforeGroupById.get(afterGroup.id);
      let entry = groupMap.get(afterGroup.id);
      if (!beforeGroup) {
        entry = new Y.Map<unknown>();
        writeGroupMap(entry, afterGroup, groupOrderUpdates.get(afterGroup.id) ?? currentGroupKeys.get(afterGroup.id) ?? generateKeyBetween(null, null));
        groupMap.set(afterGroup.id, entry);
        groupOrderUpdates.delete(afterGroup.id);
        mutated = true;
        continue;
      }

      if (!(entry instanceof Y.Map)) continue;
      if (beforeGroup.name !== afterGroup.name) {
        entry.set('name', afterGroup.name);
        mutated = true;
      }
      if (beforeGroup.visible !== afterGroup.visible) {
        entry.set('visible', afterGroup.visible);
        mutated = true;
      }
      if (!sameMembers(beforeGroup.members, afterGroup.members)) {
        let membersMap = entry.get('members');
        if (!(membersMap instanceof Y.Map)) {
          membersMap = new Y.Map<string>();
          entry.set('members', membersMap);
        }
        syncGroupMembersMap(membersMap as Y.Map<string>, beforeGroup.members, afterGroup.members);
        mutated = true;
      }
    }

    groupOrderUpdates.forEach((newKey, id) => {
      const entry = groupMap.get(id);
      if (entry instanceof Y.Map && entry.get('orderKey') !== newKey) {
        entry.set('orderKey', newKey);
        mutated = true;
      }
    });

    if (mutated) {
      meta.set('updatedAt', after.updatedAt);
    }
  }, origin);

  return mutated;
}
