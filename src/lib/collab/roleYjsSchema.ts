import { changedDecorationIndices, rememberDecorationTransforms } from '../editor/decorationEdits';
import type { RoleHistoryPatch } from '../editor/editorHistoryTypes';
import { isDirectYjsPatch } from '../editor/editorRoleHistoryPatch';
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
import {
  compareOrderKeys,
  generateKeyBetween,
  generateNKeysBetween,
  UnsplittableFractionalBoundsError
} from './fractionalIndex';

export const Y_ROOT_META = 'meta';
export const Y_ROOT_DECOS = 'decorations';
export const Y_ROOT_GROUPS = 'groups';
export const LOCAL_YJS_ORIGIN = 'local-editor';

const BODY_PARTS: readonly BodyPartTab[] = ['head', 'hand', 'foot', 'cape'];
// Missing metadata must project identically across peers and reloads.
const UNKNOWN_UPDATED_AT = '1970-01-01T00:00:00.000Z';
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

interface RoleRoots {
  meta: Y.Map<unknown>;
  decorations: Y.Map<Y.Map<unknown>>;
  groups: Y.Map<Y.Map<unknown>>;
}

// A replacement is one sequence item. Concurrent imports are ordered by Yjs
// as whole documents, so undoing one cannot resurrect layers in another.
function imports(doc: Y.Doc) {
  return doc.getArray<Y.Map<unknown>>('roleImports');
}

// A delayed command can carry the same layer IDs as a newly imported role.
// Associate snapshots with their source without adding fields to exported JSON.
type SnapshotSource = {
  meta: Y.Map<unknown>;
  layers: Map<string, Y.Map<unknown>>;
  groups: Map<string, Y.Map<unknown>>;
};
const sources = new WeakMap<Y.Doc, WeakMap<RoleDocument, SnapshotSource>>();
function rememberSource(doc: Y.Doc, meta: Y.Map<unknown>, role: RoleDocument, source?: SnapshotSource) {
  let versions = sources.get(doc);
  if (!versions) sources.set(doc, versions = new WeakMap());
  if (!source) {
    const roots = getRoleYRoots(doc);
    source = { meta, layers: new Map(roots.decorations.entries()), groups: new Map(roots.groups.entries()) };
  }
  versions.set(role, source);
  return role;
}

function nestedRoots(version: Y.Map<unknown>): RoleRoots {
  return {
    meta: version.get(Y_ROOT_META) as RoleRoots['meta'],
    decorations: version.get(Y_ROOT_DECOS) as RoleRoots['decorations'],
    groups: version.get(Y_ROOT_GROUPS) as RoleRoots['groups']
  };
}

export function getRoleYRoots(doc: Y.Doc): RoleRoots {
  const versions = imports(doc);
  for (let i = versions.length - 1; i >= 0; i--) {
    const version = versions.get(i);
    const id = version.get('importId');
    // Older snapshots have no marker. A restored copy of an undone import
    // must stay hidden even if a peer restored it while disconnected.
    if (typeof id !== 'string' || doc.getMap('roleImportAuthors').has(id)) return nestedRoots(version);
  }
  return {
    meta: doc.getMap<unknown>(Y_ROOT_META),
    decorations: doc.getMap<Y.Map<unknown>>(Y_ROOT_DECOS),
    groups: doc.getMap<Y.Map<unknown>>(Y_ROOT_GROUPS)
  };
}

export function retainYjsDecorationIds(doc: Y.Doc, snapshot: RoleDocument, ids: readonly string[]): string[] {
  const source = sources.get(doc)?.get(snapshot);
  const { meta, decorations } = getRoleYRoots(doc);
  if (!source || source.meta !== meta) return [];
  return ids.filter(id => source.layers.has(id) && source.layers.get(id) === decorations.get(id));
}

export function isYDocInitialized(doc: Y.Doc): boolean {
  return getRoleYRoots(doc).meta.has('schemaVersion');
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

// Concurrent moves can leave multiple membership keys for a single child.
// Resolve them independently of display order, packet order and Y.Map iteration.
// Keep reads pure so loading a snapshot cannot generate a new sync update.
function conflictingMemberships(groups: Y.Map<Y.Map<unknown>>, layers: Y.Map<Y.Map<unknown>>) {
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

function layerOrderKey(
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

function applyIncrementalLayerMutations(
  current: RoleDocument,
  meta: Y.Map<unknown>,
  decorations: Y.Map<Y.Map<unknown>>,
  structIds: ReadonlySet<string>,
  positions: WeakMap<object, number>,
  decoCache: WeakMap<object, DecorationLayer>
): { layerOrder: string[]; decorations: DecorationLayer[] } | null {
  const deleted = new Set<string>();
  const added: string[] = [];
  for (const id of structIds) {
    if (decorations.has(id)) added.push(id);
    else deleted.add(id);
  }

  let nextOrder = current.layerOrder;
  let nextDecos = current.decorations;
  let minShiftIdx = nextDecos.length;

  if (deleted.size || added.some((id) => nextOrder.includes(id))) {
    const removed = new Set([...deleted, ...added]);
    const filteredOrder: string[] = [];
    for (let i = 0; i < nextOrder.length; i += 1) {
      if (!removed.has(nextOrder[i])) filteredOrder.push(nextOrder[i]);
    }
    const filteredDecos: DecorationLayer[] = [];
    for (let i = 0; i < nextDecos.length; i += 1) {
      if (removed.has(nextDecos[i].id)) {
        if (i < minShiftIdx) minShiftIdx = i;
      } else {
        filteredDecos.push(nextDecos[i]);
      }
    }
    nextOrder = filteredOrder;
    nextDecos = filteredDecos;
  } else if (added.length) {
    nextOrder = nextOrder.slice();
    nextDecos = nextDecos.slice();
  }

  let headIndex = nextOrder.indexOf(HEAD_LAYER_ID);
  if (headIndex < 0) return null;

  for (const id of added) {
    const entry = decorations.get(id);
    if (!(entry instanceof Y.Map)) return null;
    const key = typeof entry.get('orderKey') === 'string' ? (entry.get('orderKey') as string) : 'V';
    const deco = decoCache.get(entry) ?? readDecoration(id, entry);
    decoCache.set(entry, deco);

    let lo = 0;
    let hi = nextOrder.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const midId = nextOrder[mid];
      const midKey = layerOrderKey(midId, meta, decorations);
      const cmp = midKey < key ? -1 : midKey > key ? 1 : midId < id ? -1 : midId > id ? 1 : 0;
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    nextOrder.splice(lo, 0, id);
    if (lo <= headIndex) headIndex += 1;
    const decoIdx = lo > headIndex ? lo - 1 : lo;
    nextDecos.splice(decoIdx, 0, deco);
    if (decoIdx < minShiftIdx) minShiftIdx = decoIdx;
  }

  for (let i = minShiftIdx; i < nextDecos.length; i += 1) {
    const entry = decorations.get(nextDecos[i].id);
    if (entry) positions.set(entry, i);
  }
  return { layerOrder: nextOrder, decorations: nextDecos };
}

// Keep the last canonical projection separate from transient UI state.
// Only structural changes invalidate the layer index.
export function createRoleProjection(doc: Y.Doc) {
  let { meta, decorations, groups } = getRoleYRoots(doc);
  let current: RoleDocument | undefined;
  let positions = new WeakMap<object, number>();
  const decoCache = new WeakMap<object, DecorationLayer>();
  const pending = new Set<number>();
  const pendingStructIds = new Set<string>();
  let groupPositions = new WeakMap<object, number>();
  const pendingGroupNames = new Set<number>();
  let onlyTransforms = true;
  let metadataDirty = false;
  let nameDirty = false;

  function invalidateAll() {
    current = undefined;
    pending.clear();
    pendingStructIds.clear();
    pendingGroupNames.clear();
    onlyTransforms = true;
  }

  function observe(transaction: Y.Transaction) {
    for (const [type] of transaction.changed) {
      decoCache.delete(type);
    }
    if (!current) return;

    const decoChangedKeys = (transaction.changed as Map<object, Set<string | null>>).get(decorations);
    let newEntries: Set<object> | undefined;
    if (decoChangedKeys) {
      if (groups.size > 0 || pendingStructIds.size + decoChangedKeys.size > 16) {
        invalidateAll();
        return;
      }
      newEntries = new Set();
      for (const key of decoChangedKeys) {
        if (typeof key !== 'string' || key === HEAD_LAYER_ID) {
          invalidateAll();
          return;
        }
        pendingStructIds.add(key);
        const entry = decorations.get(key);
        if (entry instanceof Y.Map && !positions.has(entry)) newEntries.add(entry);
      }
    }

    for (const [type, keys] of transaction.changed) {
      if (Object.is(type, decorations) || newEntries?.has(type)) continue;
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
      const groupIndex = groupPositions.get(type);
      if (groupIndex !== undefined && keys.size === 1 && keys.has('name')) {
        pendingGroupNames.add(groupIndex);
        continue;
      }
      const index = positions.get(type);
      if (index === undefined) {
        invalidateAll();
        return;
      }
      if (keys.has('orderKey')) {
        if (groups.size === 0 && pendingStructIds.size === 0 && keys.size === 1 && current.decorations[index]) {
          pendingStructIds.add(current.decorations[index].id);
          continue;
        }
        invalidateAll();
        return;
      }
      pending.add(index);
      if (onlyTransforms) onlyTransforms = [...keys].every(key => key !== null && TRANSFORM_KEYS.has(key));
    }
  }

  function read(): RoleDocument {
    if (!current) {
      nameDirty = metadataDirty = false;
      ({ meta, decorations, groups } = getRoleYRoots(doc));
      current = yDocToRoleDocument(doc, decoCache);
      positions = new WeakMap();
      current.decorations.forEach((layer, i) => {
        const entry = decorations.get(layer.id);
        if (entry) positions.set(entry, i);
      });
      groupPositions = new WeakMap();
      current.groups?.forEach((group, i) => {
        const entry = groups.get(group.id);
        if (entry) groupPositions.set(entry, i);
      });
      return current;
    }
    const source = sources.get(doc)?.get(current);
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
      const entry = decorations.get(id);
      if (!(entry instanceof Y.Map)) continue;
      const updated = readDecoration(id, entry);
      decoCache.set(entry, updated);
      items[i] = updated;
    }
    if (onlyTransforms && pending.size) rememberDecorationTransforms(current.decorations, items, [...pending]);
    pending.clear();
    onlyTransforms = true;

    let nextLayerOrder = current.layerOrder;
    let nextDecos = items;
    if (pendingStructIds.size) {
      const structIds = new Set(pendingStructIds);
      pendingStructIds.clear();
      const applied = applyIncrementalLayerMutations(
        { ...current, decorations: items },
        meta,
        decorations,
        structIds,
        positions,
        decoCache
      );
      if (!applied) {
        current = undefined;
        return read();
      }
      nextLayerOrder = applied.layerOrder;
      nextDecos = applied.decorations;
    }

    let projectedGroups = current.groups;
    if (pendingGroupNames.size && projectedGroups) {
      projectedGroups = projectedGroups.slice();
      for (const i of pendingGroupNames) {
        const group = projectedGroups[i];
        projectedGroups[i] = { ...group, name: asString(groups.get(group.id)?.get('name'), group.id) };
      }
    }
    pendingGroupNames.clear();
    current = {
      ...current,
      layerOrder: nextLayerOrder,
      decorations: nextDecos,
      groups: projectedGroups,
      updatedAt: asString(meta.get('updatedAt'), UNKNOWN_UPDATED_AT)
    };
    return rememberSource(doc, meta, current, source);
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
  const canonicalOrder = normalizeLayerOrder(role.layerOrder, role.decorations);
  const layerKeys = generateNKeysBetween(null, null, canonicalOrder.length);
  const orderKeyById = new Map<string, string>();
  for (let i = 0; i < canonicalOrder.length; i += 1) {
    orderKeyById.set(canonicalOrder[i], layerKeys[i]);
  }

  doc.transact(() => {
    const versions = imports(doc);
    if (isYDocInitialized(doc)) {
      const version = new Y.Map<unknown>();
      // Two peers undoing concurrent replacements can independently restore
      // the same predecessor. Only its author's undo removes this marker.
      const id = doc.clientID + ':' + Y.getState(doc.store, doc.clientID);
      doc.getMap('roleImportAuthors').set(id, true);
      version.set('importId', id);
      for (const key of [Y_ROOT_META, Y_ROOT_DECOS, Y_ROOT_GROUPS]) version.set(key, new Y.Map());
      const previous = versions.length;
      versions.push([version]);
      // Remove only versions observed locally, never a concurrent replacement.
      if (previous) versions.delete(0, previous);
    }
    const { meta, decorations: decoMap, groups: groupMap } = getRoleYRoots(doc);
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
    rememberSource(doc, meta, role);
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

  const resolvedKey = (id: string | undefined): string | null =>
    id === undefined ? null : (updates.get(id) ?? currentKeyById.get(id) ?? null);

  let index = 0;
  while (index < targetOrder.length) {
    if (currentKeyById.has(targetOrder[index])) {
      index++;
      continue;
    }
    let start = index;
    while (index < targetOrder.length && !currentKeyById.has(targetOrder[index])) index++;
    let left = start ? resolvedKey(targetOrder[start - 1]) : null;
    let right = currentKeyById.get(targetOrder[index]) ?? null;
    // Concurrent inserts can share a key. Split only the tied run on the
    // right, leaving unrelated anchors (and their undo history) untouched.
    while (left !== null && right === left) {
      index++;
      while (index < targetOrder.length && !currentKeyById.has(targetOrder[index])) index++;
      right = currentKeyById.get(targetOrder[index]) ?? null;
    }

    while (true) {
      try {
        const keys = generateNKeysBetween(left, right, index - start);
        keys.forEach((key, i) => updates.set(targetOrder[start + i], key));
        break;
      } catch (error) {
        if (!(error instanceof UnsplittableFractionalBoundsError)) throw error;
        // Expand the local window so adjacent `'0'`/`'00'` bounds rebalance cleanly.
        if (start > 0) {
          start -= 1;
          left = start ? resolvedKey(targetOrder[start - 1]) : null;
        } else if (index < targetOrder.length) {
          index += 1;
          right = currentKeyById.get(targetOrder[index]) ?? null;
        } else {
          throw error;
        }
        while (left !== null && right === left) {
          index += 1;
          right = currentKeyById.get(targetOrder[index]) ?? null;
        }
      }
    }
  }
  return updates;
}

// Only a local insertion or move needs new keys. Stale snapshots can still
// contain remote deletions and an obsolete order for the surviving entries.
function localOrderUpdates(before: string[], after: string[], current: Map<string, string>) {
  if (before.length === after.length && before.every((id, i) => id === after[i])) return new Map<string, string>();
  const previous = new Set(before);
  // Keep surviving entries and genuinely new insertions. A replayed add
  // already exists in current, so leave its remote position fixed.
  const target = after.filter(id => previous.has(id) === current.has(id));
  const retained = new Set(target);
  const original = before.filter(id => retained.has(id));
  if (original.length === target.length && original.every((id, i) => id === target[i])) {
    return new Map<string, string>();
  }
  // Another client may already have applied this move. Preserve its keys
  // and any inserts between the requested anchors without writing history.
  if (target.every((id, i) => {
    if (!current.has(id)) return false;
    if (!i) return true;
    const prev = target[i - 1];
    return (compareOrderKeys(current.get(prev)!, current.get(id)!) || compareOrderKeys(prev, id)) < 0;
  })) return new Map<string, string>();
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

function syncGroupMembersMap(membersMap: Y.Map<string>, previousMembers: readonly DecorationGroupMember[], nextMembers: readonly DecorationGroupMember[]): boolean {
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
  const updates = localOrderUpdates(previous, targetKeys, currentKeys);
  updates.forEach((orderKey, key) => {
    membersMap.set(key, orderKey);
  });
  return removed || updates.size > 0;
}

function beginYDocWriteContext(
  doc: Y.Doc,
  before: RoleDocument,
  after: RoleDocument,
  origin: unknown
) {
  if (!isYDocInitialized(doc)) {
    replaceYDocFromRole(doc, after, origin);
    return { ready: false as const, mutated: true };
  }

  const { meta, decorations: decoMap, groups: groupMap } = getRoleYRoots(doc);
  const source = sources.get(doc)?.get(before);
  if (source && source.meta !== meta) return { ready: false as const, mutated: false };
  // IDs can be reused after deletion. Only edit the map the author saw.
  const staleLayer = (id: string) => source?.layers.has(id) && source.layers.get(id) !== decoMap.get(id);
  const staleGroup = (id: string) => source?.groups.has(id) && source.groups.get(id) !== groupMap.get(id);
  rememberSource(doc, meta, after, source);

  let mutated = false;
  // Even an identical Y.Map write clears the user's redo stack.
  function write(map: Y.Map<unknown>, key: string, value: unknown) {
    if (map.get(key) === value) return;
    map.set(key, value);
    mutated = true;
  }

  function writePositionRange(nextRange: number | undefined) {
    if (meta.get('positionRange') === nextRange) return;
    if (nextRange !== undefined) meta.set('positionRange', nextRange);
    else meta.delete('positionRange');
    mutated = true;
  }

  return {
    ready: true as const,
    meta,
    decoMap,
    groupMap,
    source,
    staleLayer,
    staleGroup,
    write,
    writePositionRange,
    markMutated: () => {
      mutated = true;
    },
    isMutated: () => mutated,
    commitUpdatedAt: () => {
      if (mutated) meta.set('updatedAt', after.updatedAt);
    }
  };
}

function findSameOrderChangedDecorationIndices(
  before: RoleDocument,
  after: RoleDocument
): number[] | undefined {
  if (
    before.name !== after.name ||
    before.camp !== after.camp ||
    before.gender !== after.gender ||
    before.positionRange !== after.positionRange ||
    before.parts !== after.parts ||
    before.partFrames !== after.partFrames ||
    before.partScales !== after.partScales ||
    before.headLayer !== after.headLayer ||
    before.layerOrder !== after.layerOrder ||
    before.groups !== after.groups ||
    before.decorations.length !== after.decorations.length
  ) {
    return undefined;
  }
  const indices: number[] = [];
  for (let i = 0; i < before.decorations.length; i += 1) {
    const prev = before.decorations[i];
    const next = after.decorations[i];
    if (prev !== next) {
      if (prev.id !== next.id) return undefined;
      indices.push(i);
    }
  }
  return indices;
}

function tryApplySimpleLayerDiff(
  doc: Y.Doc,
  ctx: {
    meta: Y.Map<unknown>;
    decoMap: Y.Map<Y.Map<unknown>>;
    groupMap: Y.Map<Y.Map<unknown>>;
    source: SnapshotSource | undefined;
    staleLayer: (id: string) => boolean | undefined;
    markMutated: () => void;
    isMutated: () => boolean;
    commitUpdatedAt: () => void;
  },
  before: RoleDocument,
  after: RoleDocument,
  origin: unknown
): boolean | null {
  const { meta, decoMap, groupMap, source, staleLayer } = ctx;
  if (
    before.name !== after.name ||
    before.camp !== after.camp ||
    before.gender !== after.gender ||
    before.positionRange !== after.positionRange ||
    before.parts !== after.parts ||
    before.partFrames !== after.partFrames ||
    before.partScales !== after.partScales ||
    before.headLayer !== after.headLayer ||
    before.groups !== after.groups ||
    groupMap.size > 0 ||
    decoMap.size !== before.decorations.length
  ) {
    return null;
  }

  const bDecos = before.decorations;
  const aDecos = after.decorations;
  let p = 0;
  while (p < bDecos.length && p < aDecos.length && bDecos[p] === aDecos[p]) p += 1;
  let s = 0;
  while (p + s < bDecos.length && p + s < aDecos.length && bDecos[bDecos.length - 1 - s] === aDecos[aDecos.length - 1 - s]) {
    s += 1;
  }
  const bMidCount = bDecos.length - p - s;
  const aMidCount = aDecos.length - p - s;
  if (bMidCount > 16 || aMidCount > 16 || (bMidCount > 0 && aMidCount > 0)) return null;

  const bOrder = before.layerOrder;
  const aOrder = after.layerOrder;
  if (bOrder.length !== bDecos.length + 1 || aOrder.length !== aDecos.length + 1) return null;
  let op = 0;
  while (op < bOrder.length && op < aOrder.length && bOrder[op] === aOrder[op]) op += 1;
  let os = 0;
  while (op + os < bOrder.length && op + os < aOrder.length && bOrder[bOrder.length - 1 - os] === aOrder[aOrder.length - 1 - os]) {
    os += 1;
  }
  if (bMidCount === 0 && aMidCount === 0) {
    const midLen = bOrder.length - op - os;
    if (midLen < 2) return null;
    const endIdx = bOrder.length - 1 - os;
    let movedId: string | null = null;
    let targetIdx = -1;
    if (bOrder[op] === aOrder[endIdx]) {
      let ok = true;
      for (let k = 1; k < midLen; k += 1) {
        if (bOrder[op + k] !== aOrder[op + k - 1]) { ok = false; break; }
      }
      if (ok) { movedId = bOrder[op]; targetIdx = endIdx; }
    } else if (bOrder[endIdx] === aOrder[op]) {
      let ok = true;
      for (let k = 1; k < midLen; k += 1) {
        if (bOrder[op + k - 1] !== aOrder[op + k]) { ok = false; break; }
      }
      if (ok) { movedId = bOrder[endIdx]; targetIdx = op; }
    }
    if (!movedId || movedId === HEAD_LAYER_ID || staleLayer(movedId)) return null;
    const entry = decoMap.get(movedId);
    if (!(entry instanceof Y.Map)) return null;
    const leftId = targetIdx > 0 ? aOrder[targetIdx - 1] : null;
    const rightId = targetIdx + 1 < aOrder.length ? aOrder[targetIdx + 1] : null;
    const leftKey = leftId !== null ? layerOrderKey(leftId, meta, decoMap) : null;
    const rightKey = rightId !== null ? layerOrderKey(rightId, meta, decoMap) : null;
    if (leftKey !== null && leftKey === rightKey) return null;
    let newKey: string;
    try {
      newKey = generateKeyBetween(leftKey, rightKey);
    } catch {
      return null;
    }
    doc.transact(() => {
      if (entry.get('orderKey') !== newKey) {
        entry.set('orderKey', newKey);
        ctx.markMutated();
      }
      rememberSource(doc, meta, after, source);
      ctx.commitUpdatedAt();
    }, origin);
    return ctx.isMutated();
  }
  if (bOrder.length - op - os !== bMidCount || aOrder.length - op - os !== aMidCount) return null;

  for (let i = p; i < bDecos.length - s; i += 1) {
    const id = bDecos[i].id;
    if (staleLayer(id) || !decoMap.has(id)) return null;
  }
  let keys: string[] = [];
  if (aMidCount > 0) {
    for (let i = p; i < aDecos.length - s; i += 1) {
      if (staleLayer(aDecos[i].id) || decoMap.has(aDecos[i].id)) return null;
    }
    const leftId = op > 0 ? aOrder[op - 1] : null;
    const rightId = os > 0 ? aOrder[aOrder.length - os] : null;
    const leftKey = leftId !== null ? layerOrderKey(leftId, meta, decoMap) : null;
    const rightKey = rightId !== null ? layerOrderKey(rightId, meta, decoMap) : null;
    if (leftKey !== null && leftKey === rightKey) return null;
    try {
      keys = generateNKeysBetween(leftKey, rightKey, aMidCount);
    } catch {
      return null;
    }
  }

  const keyById = new Map<string, string>();
  if (aMidCount > 0) {
    for (let i = 0; i < aMidCount; i += 1) keyById.set(aOrder[op + i], keys[i]);
    for (let i = p; i < aDecos.length - s; i += 1) {
      const id = aDecos[i].id;
      if (staleLayer(id) || decoMap.has(id) || !keyById.has(id)) return null;
    }
  }

  const nextSource = source && { ...source, layers: new Map(source.layers) };
  doc.transact(() => {
    for (let i = p; i < bDecos.length - s; i += 1) {
      const id = bDecos[i].id;
      decoMap.delete(id);
      nextSource?.layers.delete(id);
      ctx.markMutated();
    }
    for (let i = p; i < aDecos.length - s; i += 1) {
      const deco = aDecos[i];
      const orderKey = keyById.get(deco.id)!;
      const entry = new Y.Map<unknown>();
      writeDecorationMap(entry, deco, orderKey);
      decoMap.set(deco.id, entry);
      nextSource?.layers.set(deco.id, entry);
      ctx.markMutated();
    }
    rememberSource(doc, meta, after, nextSource);
    ctx.commitUpdatedAt();
  }, origin);
  return true;
}

export function applyRoleDiffToYDoc(
  doc: Y.Doc,
  before: RoleDocument,
  after: RoleDocument,
  origin: unknown = LOCAL_YJS_ORIGIN
): boolean {
  const ctx = beginYDocWriteContext(doc, before, after, origin);
  if (!ctx.ready) return ctx.mutated;
  const { meta, decoMap, groupMap, source, staleLayer, staleGroup, write, writePositionRange } = ctx;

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

  doc.transact(() => {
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

    if (before.decorations === after.decorations && before.layerOrder === after.layerOrder &&
        before.groups === after.groups) {
      ctx.commitUpdatedAt();
      return;
    }

    // Resolve conflicts against the document before deleting any layers.
    const beforeGroups = before.groups ?? [];
    const afterGroups = after.groups ?? [];
    const beforeGroupById = new Map(beforeGroups.map((g) => [g.id, g] as const));
    const afterGroupById = new Map(afterGroups.map((g) => [g.id, g] as const));
    // Resolve identity before this transaction deletes any local members.
    const staleMembers = new Set<string>();
    for (const group of [...beforeGroups, ...afterGroups]) {
      for (const member of group.members) {
        if (member.type === 'layer' ? staleLayer(member.id) : staleGroup(member.id)) {
          staleMembers.add(memberKey(member));
        }
      }
    }
    const validMembers = (group: DecorationGroup) => staleMembers.size
      ? group.members.filter(member => !staleMembers.has(memberKey(member))) : group.members;

    // Discard losing claims in the SAME undoable transaction as the membership
    // edit. Otherwise removing the winner would suddenly expose a hidden owner.
    const decorationsChanged = before.decorations !== after.decorations;
    const layerStructureChanged = decorationsChanged || before.layerOrder !== after.layerOrder;
    const beforeDecoById = decorationsChanged
      ? new Map(before.decorations.map((item) => [item.id, item] as const))
      : undefined;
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
    if (editingMembership || addedKeys.size) {
      for (const [parent, keys] of conflictingMemberships(groupMap, decoMap)) {
        const members = groupMap.get(parent)?.get('members');
        if (members instanceof Y.Map) {
          for (const key of keys) {
            if (!editingMembership && !addedKeys.has(key)) continue;
            members.delete(key);
            ctx.markMutated();
          }
        }
      }
    }

    // Decorations diff (field updates + adds + deletes)
    // Share the lookup tables across transforms, but keep structural changes
    // local to the new snapshot, including a deliberate delete then re-add.
    const nextSource = source && { ...source };
    function recordEntry(kind: 'layers' | 'groups', id: string, entry?: Y.Map<unknown>) {
      if (!source || !nextSource) return;
      if (nextSource[kind] === source[kind]) nextSource[kind] = new Map(source[kind]);
      if (entry) nextSource[kind].set(id, entry);
      else nextSource[kind].delete(id);
    }
    if (layerStructureChanged) {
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

      const targetOrder = normalizeLayerOrder(after.layerOrder, after.decorations);
      const orderUpdates = localOrderUpdates(
        normalizeLayerOrder(before.layerOrder, before.decorations).filter(id => !staleLayer(id)),
        targetOrder.filter(id => !staleLayer(id)), currentLayerKeys
      );

      for (const [id, afterDeco] of afterDecoById ?? []) {
        if (staleLayer(id)) continue;
        const beforeDeco = beforeDecoById?.get(id);
        let entry = decoMap.get(id);
        if (!beforeDeco) {
          if (entry) continue;
          entry = new Y.Map<unknown>();
          writeDecorationMap(entry, afterDeco, orderUpdates.get(id) ?? currentLayerKeys.get(id) ?? generateKeyBetween(null, null));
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
        if (id === HEAD_LAYER_ID) {
          if (headMap.get('orderKey') !== newKey) {
            headMap.set('orderKey', newKey);
            ctx.markMutated();
          }
          return;
        }
        const entry = decoMap.get(id);
        if (entry instanceof Y.Map && entry.get('orderKey') !== newKey) {
          entry.set('orderKey', newKey);
          ctx.markMutated();
        }
      });
    }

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
        if (entry) continue;
        entry = new Y.Map<unknown>();
        writeGroupMap(entry, { ...afterGroup, members: validMembers(afterGroup) }, groupOrderUpdates.get(afterGroup.id) ?? currentGroupKeys.get(afterGroup.id) ?? generateKeyBetween(null, null));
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
      if (!sameMembers(previousMembers, nextMembers)) {
        let membersMap = entry.get('members');
        if (!(membersMap instanceof Y.Map)) {
          membersMap = new Y.Map<string>();
          entry.set('members', membersMap);
          ctx.markMutated();
        }
        if (syncGroupMembersMap(membersMap as Y.Map<string>, previousMembers, nextMembers)) ctx.markMutated();
      }
    }

    groupOrderUpdates.forEach((newKey, id) => {
      const entry = groupMap.get(id);
      if (entry instanceof Y.Map && entry.get('orderKey') !== newKey) {
        entry.set('orderKey', newKey);
        ctx.markMutated();
      }
    });

    rememberSource(doc, meta, after, nextSource);
    ctx.commitUpdatedAt();
  }, origin);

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
