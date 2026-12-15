import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import type { DecorationLayer, RoleDocument } from '../../../types/role';
import { rememberDecorationTransforms } from '../../editor/decorationEdits';
import {
  TRANSFORM_KEYS,
  UNKNOWN_UPDATED_AT,
  asString,
  getRoleYRoots,
  getSnapshotSource,
  rememberSource
} from './roots';
import {
  layerOrderKey,
  readDecoration,
  readMetadata,
  yDocToRoleDocument
} from './read';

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

  function rebuildIndex(snapshot: RoleDocument) {
    positions = new WeakMap();
    snapshot.decorations.forEach((layer, i) => {
      const entry = decorations.get(layer.id);
      if (entry) positions.set(entry, i);
    });
    groupPositions = new WeakMap();
    snapshot.groups?.forEach((group, i) => {
      const entry = groups.get(group.id);
      if (entry) groupPositions.set(entry, i);
    });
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

  function applyPendingMetadata(snapshot: RoleDocument): RoleDocument {
    let next = snapshot;
    if (metadataDirty) {
      next = { ...next, ...readMetadata(meta) };
    } else if (nameDirty) {
      const name = meta.get('name');
      next = { ...next, name: typeof name === 'string' ? name : readMetadata(meta).name };
    }
    nameDirty = metadataDirty = false;
    return next;
  }

  function applyPendingDecorations(snapshot: RoleDocument): DecorationLayer[] {
    const items = pending.size ? snapshot.decorations.slice() : snapshot.decorations;
    for (const i of pending) {
      const id = items[i].id;
      const entry = decorations.get(id);
      if (!(entry instanceof Y.Map)) continue;
      const updated = readDecoration(id, entry);
      decoCache.set(entry, updated);
      items[i] = updated;
    }
    if (onlyTransforms && pending.size) rememberDecorationTransforms(snapshot.decorations, items, [...pending]);
    pending.clear();
    onlyTransforms = true;
    return items;
  }

  function read(): RoleDocument {
    if (!current) {
      nameDirty = metadataDirty = false;
      ({ meta, decorations, groups } = getRoleYRoots(doc));
      current = yDocToRoleDocument(doc, decoCache);
      rebuildIndex(current);
      return current;
    }

    const source = getSnapshotSource(doc, current);
    current = applyPendingMetadata(current);
    const items = applyPendingDecorations(current);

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
