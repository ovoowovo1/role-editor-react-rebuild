import type {
  DecorationGroup,
  DecorationLayer,
  RoleDocument
} from '../../types/role';
import { decorationTransformsBetween, editDecorationArrayByIds } from './decorationEdits';
import { diffPersistentDecorationArray } from './persistentDecorationArray';
import { cloneGroup } from './groupTree';
import {
  type HistoryIdPool,
  type HistoryValueChange,
  type RoleHistoryEntry,
  type RoleHistoryPatch
} from './editorHistoryTypes';
import {
  applyGroupPatchFields,
  applyHeadLayerPatchValues,
  diffDecorationNonVisibleFields,
  diffHeadLayerIntoPatch,
  diffRoleMetaIntoPatch,
  GROUP_FIELD_KEYS,
  pickHistoryValue,
  setGroupPatchField,
  type GroupFieldKey
} from './roleFieldKeys';

export function createHistoryIdPool(): HistoryIdPool {
  return { ids: [], indexById: new Map() };
}

export function internHistoryId(pool: HistoryIdPool, id: string): number {
  const existing = pool.indexById.get(id);
  if (existing !== undefined) return existing;
  const index = pool.ids.length;
  pool.ids.push(id);
  pool.indexById.set(id, index);
  return index;
}

export function isDirectYjsPatch(patch: RoleHistoryPatch): boolean {
  if (
    patch.layerOrder ||
    patch.decorations.order ||
    patch.decorations.presence.length > 0 ||
    patch.groups.order ||
    patch.groups.presence.length > 0
  ) {
    return false;
  }
  for (const field of patch.groups.fields) {
    if ('members' in field.after || 'members' in field.before) return false;
  }
  return true;
}

export function createEmptyRoleHistoryPatch(idPool: HistoryIdPool = createHistoryIdPool()): RoleHistoryPatch {
  return {
    idPool,
    headLayer: {},
    decorations: { fields: [], presence: [], visibility: null, order: null },
    groups: { fields: [], presence: [], order: null }
  };
}

export function createDecorationDiffCollector(idPool: HistoryIdPool, patch: RoleHistoryPatch) {
  const visibilityIndices: number[] = [];
  const visibilityBefore: number[] = [];
  const visibilityAfter: number[] = [];

  return {
    recordPair(beforeLayer: DecorationLayer, afterLayer: DecorationLayer): boolean {
      let changed = false;
      if (beforeLayer.visible !== afterLayer.visible) {
        visibilityIndices.push(internHistoryId(idPool, beforeLayer.id));
        visibilityBefore.push(beforeLayer.visible ? 1 : 0);
        visibilityAfter.push(afterLayer.visible ? 1 : 0);
        changed = true;
      }
      const fieldDiff = diffDecorationNonVisibleFields(beforeLayer, afterLayer);
      if (fieldDiff) {
        patch.decorations.fields.push({
          index: internHistoryId(idPool, beforeLayer.id),
          before: fieldDiff.before,
          after: fieldDiff.after
        });
        changed = true;
      }
      return changed;
    },
    flushVisibility(): void {
      if (visibilityIndices.length) {
        patch.decorations.visibility = {
          indices: Uint32Array.from(visibilityIndices),
          before: Uint8Array.from(visibilityBefore),
          after: Uint8Array.from(visibilityAfter)
        };
      }
    }
  };
}

function cloneLayer(layer: DecorationLayer): DecorationLayer {
  return { ...layer };
}

function cloneGroupValue(group: DecorationGroup): DecorationGroup {
  return cloneGroup(group);
}

const EMPTY_GROUPS: readonly DecorationGroup[] = [];

function sameStringOrder(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Ordinary edits retain membership and order; only structural edits need ID maps and order arrays. */
function diffHistoryCollection<T extends { id: string }>(
  before: readonly T[],
  after: readonly T[],
  idPool: HistoryIdPool,
  update: (before: T, after: T) => void,
  presence: (before: T | undefined, after: T | undefined, index: number) => void
): HistoryValueChange<Uint32Array> | null {
  if (before === after) return null;
  if (before.length === after.length) {
    let sameOrder = true;
    const diffs: Array<[T, T]> = [];
    for (let index = 0; index < before.length; index += 1) {
      const prev = before[index];
      const next = after[index];
      if (prev === next) continue;
      if (prev.id !== next.id) {
        sameOrder = false;
        break;
      }
      diffs.push([prev, next]);
    }
    if (sameOrder) {
      for (const [prev, next] of diffs) update(prev, next);
      return null;
    }
  }

  const remaining = new Map(after.map((value) => [value.id, value]));
  for (const previous of before) {
    const next = remaining.get(previous.id);
    if (!next) presence(previous, undefined, internHistoryId(idPool, previous.id));
    else if (next !== previous) update(previous, next);
    remaining.delete(previous.id);
  }
  for (const added of remaining.values()) {
    presence(undefined, added, internHistoryId(idPool, added.id));
  }
  return {
    before: Uint32Array.from(before, (item) => internHistoryId(idPool, item.id)),
    after: Uint32Array.from(after, (item) => internHistoryId(idPool, item.id))
  };
}

function diffDecorationHistoryCollection(
  before: readonly DecorationLayer[],
  after: readonly DecorationLayer[],
  idPool: HistoryIdPool,
  update: (before: DecorationLayer, after: DecorationLayer) => void,
  presence: (before: DecorationLayer | undefined, after: DecorationLayer | undefined, index: number) => void
): HistoryValueChange<Uint32Array> | null {
  if (before === after) return null;
  if (before.length === after.length) {
    const knownChanged = decorationTransformsBetween(before, after);
    if (knownChanged) {
      let valid = true;
      const seen = knownChanged.length > 1 ? new Set<number>() : null;
      const diffs: Array<[DecorationLayer, DecorationLayer]> = [];
      for (const index of knownChanged) {
        if (seen) {
          if (seen.has(index)) continue;
          seen.add(index);
        }
        const prev = before[index];
        const next = after[index];
        if (!prev || !next || prev.id !== next.id) {
          valid = false;
          break;
        }
        if (prev !== next) diffs.push([prev, next]);
      }
      if (valid) {
        for (const [prev, next] of diffs) update(prev, next);
        return null;
      }
    }

    const persistentDiffs: Array<[DecorationLayer, DecorationLayer]> = [];
    const persistentSameOrder = diffPersistentDecorationArray(before, after, (prev, next) => {
      if (prev.id !== next.id) return false;
      persistentDiffs.push([prev, next]);
      return true;
    });
    if (persistentSameOrder === true) {
      for (const [prev, next] of persistentDiffs) update(prev, next);
      return null;
    }
  }
  return diffHistoryCollection(before, after, idPool, update, presence);
}

function membersEqual(a: DecorationGroup['members'], b: DecorationGroup['members']): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((member, index) => member.type === b[index].type && member.id === b[index].id);
}

function groupFieldEqual(group: DecorationGroup, other: DecorationGroup, key: GroupFieldKey): boolean {
  if (key === 'members') return membersEqual(group.members, other.members);
  return group[key] === other[key];
}

function copyGroupFields(
  group: DecorationGroup,
  keys: readonly GroupFieldKey[]
): Partial<Omit<DecorationGroup, 'id'>> {
  const result: Partial<Omit<DecorationGroup, 'id'>> = {};
  for (const key of keys) {
    setGroupPatchField(result, group, key);
  }
  return result;
}

function hasHeadLayerChanges(headLayer: RoleHistoryPatch['headLayer']): boolean {
  return Object.keys(headLayer).length > 0;
}

function hasSubstantivePatchChanges(patch: RoleHistoryPatch): boolean {
  return Boolean(
    patch.schemaVersion ||
      patch.name ||
      patch.camp ||
      patch.gender ||
      patch.positionRange ||
      patch.parts ||
      patch.partFrames ||
      patch.partScales ||
      patch.layerOrder ||
      hasHeadLayerChanges(patch.headLayer) ||
      patch.decorations.fields.length ||
      patch.decorations.presence.length ||
      patch.decorations.visibility ||
      patch.decorations.order ||
      patch.groups.fields.length ||
      patch.groups.presence.length ||
      patch.groups.order
  );
}

export function createRoleHistoryPatch(
  before: RoleDocument,
  after: RoleDocument,
  idPool: HistoryIdPool = createHistoryIdPool()
): RoleHistoryPatch | null {
  const patch = createEmptyRoleHistoryPatch(idPool);

  diffRoleMetaIntoPatch(before, after, patch);
  if (!sameStringOrder(before.layerOrder, after.layerOrder)) {
    patch.layerOrder = {
      before: Uint32Array.from(before.layerOrder ?? [], (id) => internHistoryId(idPool, id)),
      after: Uint32Array.from(after.layerOrder ?? [], (id) => internHistoryId(idPool, id))
    };
  }

  diffHeadLayerIntoPatch(before.headLayer, after.headLayer, patch);

  const decoDiffs = createDecorationDiffCollector(idPool, patch);
  patch.decorations.order = diffDecorationHistoryCollection(before.decorations, after.decorations, idPool, (beforeLayer, afterLayer) => {
    decoDiffs.recordPair(beforeLayer, afterLayer);
  }, (beforeLayer, afterLayer, index) => {
    patch.decorations.presence.push({
      index,
      before: beforeLayer ? cloneLayer(beforeLayer) : null,
      after: afterLayer ? cloneLayer(afterLayer) : null
    });
  });
  decoDiffs.flushVisibility();

  patch.groups.order = diffHistoryCollection(before.groups ?? EMPTY_GROUPS, after.groups ?? EMPTY_GROUPS, idPool, (beforeGroup, afterGroup) => {
    const changedKeys = GROUP_FIELD_KEYS.filter((key) => !groupFieldEqual(beforeGroup, afterGroup, key));
    if (changedKeys.length) {
      patch.groups.fields.push({
        index: internHistoryId(idPool, beforeGroup.id),
        before: copyGroupFields(beforeGroup, changedKeys),
        after: copyGroupFields(afterGroup, changedKeys)
      });
    }
  }, (beforeGroup, afterGroup, index) => {
    patch.groups.presence.push({
      index,
      before: beforeGroup ? cloneGroupValue(beforeGroup) : null,
      after: afterGroup ? cloneGroupValue(afterGroup) : null
    });
  });

  if (!hasSubstantivePatchChanges(patch)) return null;
  if (before.updatedAt !== after.updatedAt) patch.updatedAt = { before: before.updatedAt, after: after.updatedAt };
  return patch;
}

export function makeRoleHistoryEntry(
  before: RoleDocument,
  after: RoleDocument,
  selectionIds?: string[],
  inverseSelectionIds: string[] | undefined = selectionIds,
  idPool?: HistoryIdPool
): RoleHistoryEntry | null {
  const patch = createRoleHistoryPatch(before, after, idPool);
  if (!patch) return null;
  if (selectionIds === undefined && inverseSelectionIds === undefined) {
    return { kind: 'patch', patch };
  }
  return {
    kind: 'patch',
    patch,
    selectionIds,
    inverseSelectionIds
  };
}

type HistoryDirection = 'before' | 'after';

const historyValue = pickHistoryValue;

function applyDecorationFields(
  layer: DecorationLayer,
  fields: Partial<Omit<DecorationLayer, 'id' | 'visible'>>
): DecorationLayer {
  return { ...layer, ...fields };
}

const applyGroupFields = applyGroupPatchFields;

function orderedByHistoryIds<T extends { id: string }>(
  values: Map<string, T>,
  order: Uint32Array | null,
  idPool: HistoryIdPool
): T[] {
  if (!order) return Array.from(values.values());
  const ordered: T[] = [];
  for (const index of order) {
    const id = idPool.ids[index];
    const value = values.get(id);
    if (!value) continue;
    ordered.push(value);
    values.delete(id);
  }
  for (const value of values.values()) ordered.push(value);
  return ordered;
}

/** Lazily copy only changed decorations using WeakMap ID index; preserves PixiJS fast-path. */
function applyDecorationFieldOnlyChanges<C>(
  items: DecorationLayer[],
  changes: Map<string, C>,
  update: (item: DecorationLayer, change: C) => DecorationLayer
): DecorationLayer[] {
  if (changes.size === 0) return items;
  return editDecorationArrayByIds(items, new Set(changes.keys()), (item) => {
    const change = changes.get(item.id);
    return change === undefined ? item : update(item, change);
  });
}

/** Lazily copy only the changed collection; unrelated item references remain stable. */
function applyFieldOnlyChanges<T extends { id: string }, C>(
  items: T[],
  changes: Map<string, C>,
  update: (item: T, change: C) => T
): T[] {
  if (changes.size === 0) return items;
  if (changes.size === 1) {
    const [id, change] = changes.entries().next().value!;
    const index = items.findIndex((item) => item.id === id);
    if (index === -1) return items;
    const next = items.slice();
    next[index] = update(items[index], change);
    return next;
  }
  let next: T[] | undefined;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const change = changes.get(item.id);
    if (change !== undefined) {
      next ??= items.slice();
      next[index] = update(item, change);
    }
  }
  return next ?? items;
}

export function applyRoleHistoryPatch(
  role: RoleDocument,
  patch: RoleHistoryPatch,
  direction: HistoryDirection
): RoleDocument {
  const next: RoleDocument = { ...role };
  if (patch.schemaVersion) next.schemaVersion = historyValue(patch.schemaVersion, direction) as RoleDocument['schemaVersion'];
  if (patch.name) next.name = historyValue(patch.name, direction);
  if (patch.camp) next.camp = historyValue(patch.camp, direction);
  if (patch.gender) next.gender = historyValue(patch.gender, direction);
  if (patch.positionRange) {
    const positionRange = historyValue(patch.positionRange, direction);
    if (positionRange === undefined) delete next.positionRange;
    else next.positionRange = positionRange;
  }
  if (patch.parts) next.parts = { ...historyValue(patch.parts, direction) };
  if (patch.partFrames) next.partFrames = { ...historyValue(patch.partFrames, direction) };
  if (patch.partScales) next.partScales = { ...historyValue(patch.partScales, direction) };
  if (patch.layerOrder) {
    next.layerOrder = Array.from(historyValue(patch.layerOrder, direction), (index) => patch.idPool.ids[index]);
  }

  if (hasHeadLayerChanges(patch.headLayer)) {
    next.headLayer = applyHeadLayerPatchValues(role.headLayer, patch.headLayer, direction);
  }

  const decorations = patch.decorations;
  const visibility = decorations.visibility;
  if (!decorations.order && decorations.presence.length === 0) {
    if (decorations.fields.length || visibility) {
      type DecorationChange = Partial<Omit<DecorationLayer, 'id'>>;
      const changes = new Map<string, DecorationChange>();
      for (const change of decorations.fields) {
        changes.set(patch.idPool.ids[change.index], historyValue(change, direction));
      }
      if (visibility) {
        const values = visibility[direction];
        visibility.indices.forEach((index, position) => {
          const id = patch.idPool.ids[index];
          changes.set(id, { ...changes.get(id), visible: values[position] === 1 });
        });
      }
      next.decorations = applyDecorationFieldOnlyChanges(role.decorations, changes, (layer, change) => ({ ...layer, ...change }));
    }
  } else {
    const decorationValues = new Map(role.decorations.map((layer) => [layer.id, layer]));
    for (const presence of decorations.presence) {
      const id = patch.idPool.ids[presence.index];
      const value = historyValue(presence, direction);
      if (value) decorationValues.set(id, cloneLayer(value));
      else decorationValues.delete(id);
    }
    for (const change of decorations.fields) {
      const id = patch.idPool.ids[change.index];
      const layer = decorationValues.get(id);
      if (layer) decorationValues.set(id, applyDecorationFields(layer, historyValue(change, direction)));
    }
    if (visibility) {
      const values = visibility[direction];
      visibility.indices.forEach((index, position) => {
        const id = patch.idPool.ids[index];
        const layer = decorationValues.get(id);
        if (layer) decorationValues.set(id, { ...layer, visible: values[position] === 1 });
      });
    }
    next.decorations = orderedByHistoryIds(decorationValues, decorations.order?.[direction] ?? null, patch.idPool);
  }

  const groups = patch.groups;
  if (!groups.order && groups.presence.length === 0) {
    if (groups.fields.length) {
      const changes = new Map(groups.fields.map((change) => [
        patch.idPool.ids[change.index], historyValue(change, direction)
      ]));
      next.groups = applyFieldOnlyChanges(role.groups ?? [], changes, applyGroupFields);
    }
  } else {
    const groupValues = new Map((role.groups ?? []).map((group) => [group.id, group]));
    for (const presence of groups.presence) {
      const id = patch.idPool.ids[presence.index];
      const value = historyValue(presence, direction);
      if (value) groupValues.set(id, cloneGroupValue(value));
      else groupValues.delete(id);
    }
    for (const change of groups.fields) {
      const id = patch.idPool.ids[change.index];
      const group = groupValues.get(id);
      if (group) groupValues.set(id, applyGroupFields(group, historyValue(change, direction)));
    }
    next.groups = orderedByHistoryIds(groupValues, groups.order?.[direction] ?? null, patch.idPool);
  }

  if (patch.updatedAt) next.updatedAt = historyValue(patch.updatedAt, direction);
  return next;
}
