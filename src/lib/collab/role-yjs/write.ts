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
import { generateKeyBetween, generateNKeysBetween } from '../fractionalIndex';
import { localOrderUpdates } from './orderKeys';
import { conflictingMemberships, layerOrderKey } from './read';
import {
  BODY_PARTS,
  DECO_SCALAR_KEYS,
  HEAD_LAYER_SCALAR_KEYS,
  LOCAL_YJS_ORIGIN,
  Y_ROOT_DECOS,
  Y_ROOT_GROUPS,
  Y_ROOT_META,
  ensureHeadLayerMap,
  getRoleYRoots,
  getSnapshotSource,
  imports,
  isYDocInitialized,
  memberKey,
  rememberSource
} from './roots';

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
  nextMembers: readonly DecorationGroupMember[]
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
  const source = getSnapshotSource(doc, before);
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

type ReadyWriteContext = Extract<ReturnType<typeof beginYDocWriteContext>, { ready: true }>;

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
  ctx: ReadyWriteContext,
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

function pruneConflictingGroupMemberships(
  ctx: ReadyWriteContext,
  before: RoleDocument,
  after: RoleDocument,
  beforeGroups: readonly DecorationGroup[],
  afterGroups: readonly DecorationGroup[],
  beforeGroupById: ReadonlyMap<string, DecorationGroup>,
  afterGroupById: ReadonlyMap<string, DecorationGroup>,
  validMembers: (group: DecorationGroup) => readonly DecorationGroupMember[]
): void {
  const { decoMap, groupMap, staleGroup } = ctx;
  const beforeDecoById = before.decorations !== after.decorations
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
}

function applyDecorationStructureDiff(
  ctx: ReadyWriteContext,
  before: RoleDocument,
  after: RoleDocument,
  headMap: Y.Map<unknown>,
  recordEntry: (kind: 'layers' | 'groups', id: string, entry?: Y.Map<unknown>) => void
): void {
  const { decoMap, staleLayer, write } = ctx;
  const beforeDecoById = before.decorations !== after.decorations
    ? new Map(before.decorations.map((item) => [item.id, item] as const))
    : undefined;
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

function applyGroupStructureDiff(
  ctx: ReadyWriteContext,
  beforeGroups: readonly DecorationGroup[],
  afterGroups: readonly DecorationGroup[],
  beforeGroupById: ReadonlyMap<string, DecorationGroup>,
  afterGroupById: ReadonlyMap<string, DecorationGroup>,
  validMembers: (group: DecorationGroup) => readonly DecorationGroupMember[],
  recordEntry: (kind: 'layers' | 'groups', id: string, entry?: Y.Map<unknown>) => void
): void {
  const { groupMap, staleGroup, write } = ctx;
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
      writeGroupMap(
        entry,
        { ...afterGroup, members: validMembers(afterGroup).slice() },
        groupOrderUpdates.get(afterGroup.id) ?? currentGroupKeys.get(afterGroup.id) ?? generateKeyBetween(null, null)
      );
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
}

export function applyRoleDiffToYDoc(
  doc: Y.Doc,
  before: RoleDocument,
  after: RoleDocument,
  origin: unknown = LOCAL_YJS_ORIGIN
): boolean {
  const ctx = beginYDocWriteContext(doc, before, after, origin);
  if (!ctx.ready) return ctx.mutated;
  const { meta, decoMap, source, staleLayer, staleGroup, write } = ctx;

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
    const headMap = applyMetadataAndHeadDiff(ctx, before, after);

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
    pruneConflictingGroupMemberships(
      ctx,
      before,
      after,
      beforeGroups,
      afterGroups,
      beforeGroupById,
      afterGroupById,
      validMembers
    );

    // Share the lookup tables across transforms, but keep structural changes
    // local to the new snapshot, including a deliberate delete then re-add.
    const nextSource = source && { ...source };
    function recordEntry(kind: 'layers' | 'groups', id: string, entry?: Y.Map<unknown>) {
      if (!source || !nextSource) return;
      if (nextSource[kind] === source[kind]) nextSource[kind] = new Map(source[kind]);
      if (entry) nextSource[kind].set(id, entry);
      else nextSource[kind].delete(id);
    }

    if (before.decorations !== after.decorations || before.layerOrder !== after.layerOrder) {
      applyDecorationStructureDiff(ctx, before, after, headMap, recordEntry);
    }
    applyGroupStructureDiff(
      ctx,
      beforeGroups,
      afterGroups,
      beforeGroupById,
      afterGroupById,
      validMembers,
      recordEntry
    );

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
