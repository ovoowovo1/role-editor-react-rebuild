import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import { diffPersistentDecorationArray } from '../../editor/persistentDecorationArray';
import type { RoleDocument } from '../../../types/role';
import { generateKeyBetween, generateLayerInsertKey, generateNKeysBetween, tryDenseLayerEdgeBatch } from '../fractionalIndex';
import { hasPlacementMode } from '../rolePlacementSlots';
import { layerOrderKey } from './read';
import { getDocOrderRevision, rememberSource } from './roots';
import { writeDecorationMap, type ReadyWriteContext } from './writeContext';

export function findSameOrderChangedDecorationIndices(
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
  if (before.decorations === after.decorations) return indices;
  const sameOrder = diffPersistentDecorationArray(before.decorations, after.decorations, (prev, next, index) => {
    if (prev.id !== next.id) return false;
    indices.push(index);
    return true;
  });
  if (sameOrder !== undefined) return sameOrder ? indices : undefined;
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

export function tryApplySimpleLayerDiff(
  doc: Y.Doc,
  ctx: ReadyWriteContext,
  before: RoleDocument,
  after: RoleDocument,
  origin: unknown
): boolean | null {
  const { meta, decoMap, groupMap, source, staleLayer } = ctx;
  const placementMode = hasPlacementMode(doc);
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
    source?.orderRevision !== getDocOrderRevision(doc) ||
    !groupMap.keys().next().done ||
    source.layers.size !== before.decorations.length
  ) {
    return null;
  }

  const neighborExists = (id: string | null): boolean => {
    if (id === null || id === HEAD_LAYER_ID) return true;
    return !staleLayer(id) && decoMap.get(id) instanceof Y.Map;
  };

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
    if (!neighborExists(leftId) || !neighborExists(rightId)) return null;
    const leftKey = leftId !== null ? layerOrderKey(leftId, meta, decoMap) : null;
    const rightKey = rightId !== null ? layerOrderKey(rightId, meta, decoMap) : null;
    if (leftKey !== null && rightKey !== null && leftKey >= rightKey) return null;
    const currentKey = entry.get('orderKey');
    if (
      typeof currentKey === 'string' &&
      (leftKey === null || leftKey < currentKey) &&
      (rightKey === null || currentKey < rightKey)
    ) {
      rememberSource(doc, meta, after, source, false);
      return false;
    }
    let newKey: string;
    try {
      newKey = leftKey !== null && rightKey !== null
        ? generateLayerInsertKey(leftKey, rightKey)
        : generateKeyBetween(leftKey, rightKey);
    } catch {
      return null;
    }
    doc.transact(() => {
      if (entry.get('orderKey') !== newKey) {
        entry.set('orderKey', newKey);
        ctx.markMutated();
      }
      rememberSource(doc, meta, after, source, true);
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
      if (
        staleLayer(aDecos[i].id) ||
        decoMap.has(aDecos[i].id) ||
        (placementMode && decoMap._map.get(aDecos[i].id)?.deleted)
      ) {
        return null;
      }
    }
    const leftId = op > 0 ? aOrder[op - 1] : null;
    const rightId = os > 0 ? aOrder[aOrder.length - os] : null;
    if (!neighborExists(leftId) || !neighborExists(rightId)) return null;
    const leftKey = leftId !== null ? layerOrderKey(leftId, meta, decoMap) : null;
    const rightKey = rightId !== null ? layerOrderKey(rightId, meta, decoMap) : null;
    if (leftKey !== null && rightKey !== null && leftKey >= rightKey) return null;
    try {
      keys = aMidCount === 1
        ? [generateLayerInsertKey(leftKey, rightKey)]
        : generateNKeysBetween(leftKey, rightKey, aMidCount);
      keys = tryDenseLayerEdgeBatch(leftKey, rightKey, aMidCount, keys) ?? keys;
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
    rememberSource(doc, meta, after, nextSource, true);
    ctx.commitUpdatedAt();
  }, origin);
  return true;
}
