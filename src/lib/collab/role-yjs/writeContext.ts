import * as Y from 'yjs';
import { hasActiveDeferredReveal } from '../ungroupIntent';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import type {
  DecorationGroup,
  DecorationLayer,
  RoleDocument
} from '../../../types/role';
import { normalizeLayerOrder } from '../../editor/layerOrdering';
import { generateKeyBetween, generateNKeysBetween } from '../fractionalIndex';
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

export function writeDecorationMap(target: Y.Map<unknown>, deco: DecorationLayer, orderKey: string): void {
  for (const key of DECO_SCALAR_KEYS) {
    target.set(key, deco[key]);
  }
  target.set('orderKey', orderKey);
}

export function writeGroupMap(target: Y.Map<unknown>, group: DecorationGroup, orderKey: string): void {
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

export function beginYDocWriteContext(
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
  rememberSource(doc, meta, after, source, false);

  let mutated = false;
  // Even an identical Y.Map write clears the user's redo stack.
  function write(map: Y.Map<unknown>, key: string, value: unknown) {
    if (map.get(key) === value && !(key === 'visible' && value === false && hasActiveDeferredReveal(map))) return;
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

export type ReadyWriteContext = Extract<ReturnType<typeof beginYDocWriteContext>, { ready: true }>;
