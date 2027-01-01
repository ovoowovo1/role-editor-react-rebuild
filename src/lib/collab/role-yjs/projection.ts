import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import type { DecorationLayer, RoleDocument } from '../../../types/role';
import { rememberDecorationTransforms } from '../../editor/decorationEdits';
import { hasCompactPlacementMode, hasPlacementMode, hasPlacementSlot, isPlacementSlot } from '../rolePlacementSlots';
import { DEFERRED_VISIBILITY, isRootExitField, UNGROUP_INTENTS } from '../ungroupIntent';
import { yTypeItem } from '../yjsInternals';
import { createDecorationReader, layerOrderKey, projectRoleDocument, type readDecoration, readMetadata, readOrderedLayers, readUpdatedAt } from './read';
import { asBoolean, asString, getRoleYRoots, getSnapshotSource, rawGroupsExcludeLayers, rememberSource, TRANSFORM_KEYS, UNKNOWN_UPDATED_AT } from './roots';

function applyIncrementalLayerMutations(
  current: RoleDocument,
  meta: Y.Map<unknown>,
  decorations: Y.Map<Y.Map<unknown>>,
  structIds: ReadonlySet<string>,
  positions: WeakMap<object, number>,
  readLayer: typeof readDecoration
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

  if (deleted.size || added.some(id => nextOrder.includes(id))) {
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
    const deco = readLayer(id, entry);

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

// A visible group can omit raw claims (for example an invalid singleton).
// Check the raw keys before retaining the projected groups across a deletion.
function canKeepGroupsForDeletion(
  transaction: Y.Transaction,
  ids: string | readonly string[],
  meta: Y.Map<unknown>,
  decorations: Y.Map<Y.Map<unknown>>,
  groups: Y.Map<Y.Map<unknown>>
): boolean {
  if (typeof ids === 'string' ? decorations.has(ids) : ids.some(id => decorations.has(id))) return false;
  for (const [target, keys] of transaction.changed) {
    if (Object.is(target, decorations)) continue;
    if (!Object.is(target, meta) || keys.size !== 1 || !keys.has('updatedAt')) return false;
  }
  return rawGroupsExcludeLayers(groups, ids);
}

function canKeepGroupsForChangedEntries(
  transaction: Y.Transaction,
  changedEntries: ReadonlySet<string | null>,
  source: ReadonlyMap<string, Y.Map<unknown>> | undefined,
  meta: Y.Map<unknown>,
  decorations: Y.Map<Y.Map<unknown>>,
  groups: Y.Map<Y.Map<unknown>>
): boolean {
  if (!source) return false;
  if (changedEntries.size === 1) {
    const id = changedEntries.values().next().value;
    return typeof id === 'string' && id !== HEAD_LAYER_ID && source.has(id) && canKeepGroupsForDeletion(transaction, id, meta, decorations, groups);
  }
  const ids: string[] = [];
  for (const id of changedEntries) {
    if (typeof id !== 'string' || id === HEAD_LAYER_ID || !source.has(id)) return false;
    ids.push(id);
  }
  return canKeepGroupsForDeletion(transaction, ids, meta, decorations, groups);
}

function changedEntriesHaveNoPlacementSlots(
  changedEntries: ReadonlySet<string | null>,
  decorations: Y.Map<Y.Map<unknown>>,
  source: ReadonlyMap<string, Y.Map<unknown>> | undefined
): boolean {
  for (const id of changedEntries) {
    if (typeof id !== 'string' || id === HEAD_LAYER_ID) return false;
    const live = decorations.get(id);
    if (live !== undefined) {
      if (!(live instanceof Y.Map) || hasPlacementSlot(live.keys())) return false;
    }
    const previous = source?.get(id);
    if (previous !== undefined) {
      if (!(previous instanceof Y.Map) || hasPlacementSlot(previous.keys())) return false;
    } else if (live === undefined) {
      return false;
    }
  }
  return true;
}

// Keep the last canonical projection separate from transient UI state.
// Only structural changes invalidate the layer index.
export function createRoleProjection(doc: Y.Doc) {
  let { meta, decorations, groups } = getRoleYRoots(doc);
  let current: RoleDocument | undefined;
  let previous: RoleDocument | undefined;
  let layerOrderDirty = false;
  let layersSourceDirty = false;
  let positions = new WeakMap<object, number>();
  const pending = new Set<number>();
  const deferredVisibility = new Set<Y.Map<unknown>>();
  const pendingStructIds = new Set<string>();
  let groupPositions = new WeakMap<object, number>();
  const pendingGroupFields = new Set<number>();
  let onlyTransforms = true;
  let metadataDirty = false;
  let nameDirty = false;
  let overlayTime: string | undefined;

  function invalidateAll() {
    previous = current ?? previous;
    current = undefined;
    // A sparse insert, removal or reorder may not have been read yet.
    // Once we discard that list the retained layer order is no longer usable.
    if (pendingStructIds.size) layerOrderDirty = true;
    layersSourceDirty = false;
    pendingStructIds.clear();
    pendingGroupFields.clear();
    onlyTransforms = true;
  }

  function observe(transaction: Y.Transaction) {
    if (!current && !previous) return;
    // Y.Map.size traverses all live group entries. The observer only needs
    // existence; its transaction-local roots and placement mode do not change.
    const hasGroups = current !== undefined && !groups.keys().next().done;
    const placementMode = hasPlacementMode(doc);
    const compactMode = placementMode && hasCompactPlacementMode(doc);
    const currentSourceLayers = current ? getSnapshotSource(doc, current)?.layers : undefined;
    const changedEntries = current ? (transaction.changed as Map<object, Set<string | null>>).get(decorations) : undefined;
    const compactEntriesSafe =
      !placementMode ||
      (compactMode &&
        (!overlayTime || overlayTime <= asString(meta.get('updatedAt'), UNKNOWN_UPDATED_AT)) &&
        (!changedEntries || changedEntriesHaveNoPlacementSlots(changedEntries, decorations, currentSourceLayers)));
    const sparse = current && !hasGroups && compactEntriesSafe;
    const boundedDeletion =
      current &&
      changedEntries &&
      (!sparse || changedEntries.size > 16) &&
      changedEntries.size > 0 &&
      changedEntries.size <= (sparse ? 256 : 1024) &&
      !layerOrderDirty &&
      !pendingStructIds.size &&
      !pending.size &&
      !pendingGroupFields.size &&
      !metadataDirty &&
      !nameDirty &&
      !placementMode &&
      canKeepGroupsForChangedEntries(transaction, changedEntries, currentSourceLayers, meta, decorations, groups);
    const newEntries = new Set<object>();
    if (
      changedEntries &&
      (boundedDeletion || (sparse && pendingStructIds.size + changedEntries.size <= 16)) &&
      [...changedEntries].every(key => typeof key === 'string' && key !== HEAD_LAYER_ID)
    ) {
      layersSourceDirty = true;
      for (const id of changedEntries as Set<string>) {
        pendingStructIds.add(id);
        const entry = decorations.get(id);
        if (entry instanceof Y.Map && !positions.has(entry)) {
          newEntries.add(entry);
          if (entry.has(DEFERRED_VISIBILITY)) deferredVisibility.add(entry);
        }
      }
    } else if (changedEntries) {
      layerOrderDirty = true;
      invalidateAll();
    }
    for (const [type, keys] of transaction.changed) {
      if (Object.is(type, doc.share.get(UNGROUP_INTENTS))) {
        for (const entity of deferredVisibility) {
          const i = positions.get(entity);
          if (i !== undefined && !yTypeItem(entity)?.deleted) pending.add(i);
          else deferredVisibility.delete(entity);
        }
      }
      if (type instanceof Y.Map && keys.has(DEFERRED_VISIBILITY)) {
        if (type.has(DEFERRED_VISIBILITY) && !yTypeItem(type)?.deleted) deferredVisibility.add(type);
        else deferredVisibility.delete(type);
      }
      if ((changedEntries && current && Object.is(type, decorations)) || newEntries.has(type)) continue;
      const index = positions.get(type);
      // Order keys are not part of DecorationLayer. Keep collecting scalar
      // changes even after a structural invalidation and across transactions.
      const orderChanged = keys.has('orderKey');
      const placementChanged = placementMode && hasPlacementSlot(keys);
      const headChanged = Object.is(type, meta.get('headLayer'));
      // A pure layer-order key cannot change standard-room group membership.
      // If another structural change follows, the existing invalidation path
      // still discards this pending move before a full projection.
      if (
        current &&
        (!placementMode || compactMode) &&
        !layerOrderDirty &&
        orderChanged &&
        keys.size === 1 &&
        index !== undefined &&
        pendingStructIds.size === 0 &&
        !headChanged
      ) {
        pendingStructIds.add(current.decorations[index].id);
        continue;
      }
      if (Object.is(type, decorations) || (Object.is(type, meta) && keys.has('headLayer')) || (orderChanged && (index !== undefined || headChanged))) {
        layerOrderDirty = true;
        pendingStructIds.clear();
      }
      if (index !== undefined && (!orderChanged || keys.size > 1) && !(placementChanged && compactMode && [...keys].every(isPlacementSlot))) pending.add(index);
      if (!current) continue;
      if (Object.is(type, meta) && !keys.has('headLayer')) {
        for (const key of keys) {
          if (key === 'name') nameDirty = true;
          else if (key !== 'updatedAt') metadataDirty = true;
        }
        continue;
      }
      if (headChanged && !orderChanged && !placementChanged) {
        metadataDirty = true;
        continue;
      }
      const groupIndex = groupPositions.get(type);
      // A group's presentation fields cannot change its membership or order.
      if (groupIndex !== undefined && keys.size === Number(keys.has('name')) + Number(keys.has('visible'))) {
        pendingGroupFields.add(groupIndex);
        continue;
      }
      if (orderChanged && !placementChanged && (index !== undefined || headChanged)) {
        if (headChanged && keys.size > 1) metadataDirty = true;
        onlyTransforms = false;
        continue;
      }
      if (index === undefined || placementChanged || (hasGroups && [...keys].some(isRootExitField))) {
        invalidateAll();
      } else if (onlyTransforms) onlyTransforms = [...keys].every(key => key !== null && TRANSFORM_KEYS.has(key));
    }
  }

  function readPendingLayers(previousLayers: DecorationLayer[], readLayer: typeof readDecoration): DecorationLayer[] {
    if (!pending.size) return previousLayers;
    const next = previousLayers.slice();
    for (const i of pending) {
      const id = next[i].id;
      const entry = decorations.get(id);
      if (entry instanceof Y.Map) next[i] = readLayer(id, entry);
    }
    return next;
  }

  function indexLayers(items: DecorationLayer[]): void {
    positions = new WeakMap();
    deferredVisibility.clear();
    items.forEach((layer, i) => {
      const entry = decorations.get(layer.id);
      if (entry) {
        positions.set(entry, i);
        if (entry.has(DEFERRED_VISIBILITY)) deferredVisibility.add(entry);
      }
    });
  }

  function cachedLayerReader(sourceItems: readonly DecorationLayer[], readLayer: typeof readDecoration, checkPending: boolean): typeof readDecoration {
    return (id, entry) => {
      const i = positions.get(entry);
      if (i !== undefined && (!checkPending || !pending.has(i)) && sourceItems[i]?.id === id) {
        return sourceItems[i];
      }
      return readLayer(id, entry);
    };
  }

  function applyPendingGroupFields(currentGroups: RoleDocument['groups']): RoleDocument['groups'] {
    if (!pendingGroupFields.size || !currentGroups) return currentGroups;
    const nextGroups = currentGroups.slice();
    for (const i of pendingGroupFields) {
      const group = nextGroups[i];
      const entry = groups.get(group.id);
      nextGroups[i] = {
        ...group,
        name: asString(entry?.get('name'), group.id),
        visible: asBoolean(entry?.get('visible'), true)
      };
    }
    return nextGroups;
  }

  function read(): RoleDocument {
    const readLayer = createDecorationReader(doc);
    if (!current) {
      nameDirty = metadataDirty = false;
      const roots = getRoleYRoots(doc);
      const retained = roots.decorations === decorations ? previous : undefined;
      const reuseOrder = retained !== undefined && roots.meta === meta && !layerOrderDirty && (!hasPlacementMode(doc) || hasCompactPlacementMode(doc));
      ({ meta, decorations, groups } = roots);
      const retainedLayers =
        reuseOrder && retained
          ? {
              layers: {
                decorations: readPendingLayers(retained.decorations, readLayer),
                layerOrder: retained.layerOrder
              },
              sources: getSnapshotSource(doc, retained)?.layers
            }
          : undefined;
      current = projectRoleDocument(
        doc,
        retained ? cachedLayerReader(retained.decorations, readLayer, true) : readLayer,
        timestamp => {
          overlayTime = timestamp;
        },
        retainedLayers
      );
      previous = undefined;
      layerOrderDirty = false;
      layersSourceDirty = false;
      pending.clear();
      if (!retainedLayers) indexLayers(current.decorations);
      groupPositions = new WeakMap();
      current.groups?.forEach((group, i) => {
        const entry = groups.get(group.id);
        if (entry) groupPositions.set(entry, i);
      });
      return current;
    }
    let source = getSnapshotSource(doc, current);
    if (metadataDirty) {
      current = { ...current, ...readMetadata(meta) };
    } else if (nameDirty) {
      const name = meta.get('name');
      current = { ...current, name: typeof name === 'string' ? name : readMetadata(meta).name };
    }
    nameDirty = metadataDirty = false;
    let { decorations: items, layerOrder } = current;
    if (layerOrderDirty) {
      pendingStructIds.clear();
      if (layersSourceDirty) {
        source = undefined;
        layersSourceDirty = false;
      }
      ({ decorations: items, layerOrder } = readOrderedLayers(
        decorations,
        meta.get('headLayer') as Y.Map<unknown> | undefined,
        cachedLayerReader(items, readLayer, true)
      ));
      indexLayers(items);
      layerOrderDirty = false;
    } else {
      items = readPendingLayers(items, readLayer);
      if (pendingStructIds.size) {
        const applied = applyIncrementalLayerMutations(
          { ...current, decorations: items },
          meta,
          decorations,
          pendingStructIds,
          positions,
          cachedLayerReader(items, readLayer, false)
        );
        pendingStructIds.clear();
        if (!applied) {
          layerOrderDirty = true;
          invalidateAll();
          return read();
        }
        source = undefined;
        layersSourceDirty = false;
        ({ decorations: items, layerOrder } = applied);
      } else if (onlyTransforms && pending.size) rememberDecorationTransforms(current.decorations, items, [...pending]);
    }
    pending.clear();
    onlyTransforms = true;

    const projectedGroups = applyPendingGroupFields(current.groups);
    pendingGroupFields.clear();
    current = {
      ...current,
      decorations: items,
      layerOrder,
      groups: projectedGroups,
      updatedAt: readUpdatedAt(meta, overlayTime)
    };
    return rememberSource(doc, meta, current, source, true);
  }

  doc.on('afterTransaction', observe);
  return read;
}
