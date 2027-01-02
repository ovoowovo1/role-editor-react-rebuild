import { HEAD_LAYER_ID } from '../../constants/layers';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { decorationTransformsBetween, layerIndex, rememberDecorationTransforms } from './decorationEdits';
import { createGroupTreeIndex, type GroupTreeIndex } from './groupTree';
import { updateDecorationArray } from './persistentDecorationArray';

export const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface LayerViewState {
  soloLayerIds: ReadonlySet<string>;
  soloGroupIds: ReadonlySet<string>;
  lockedLayerIds: ReadonlySet<string>;
  lockedGroupIds: ReadonlySet<string>;
  lockedReferenceImageIds: ReadonlySet<string>;
}

export interface EffectiveLockResolution {
  activeLockedLayerIds: ReadonlySet<string>;
  activeLockedGroupIds: ReadonlySet<string>;
  effectiveLockedLayerIds: ReadonlySet<string>;
  effectiveLockedGroupIds: ReadonlySet<string>;
  inheritedLockedLayerIds: ReadonlySet<string>;
  inheritedLockedGroupIds: ReadonlySet<string>;
}

export interface ResolvedLayerViewState extends EffectiveLockResolution {
  activeSoloLayerIds: ReadonlySet<string>;
  activeSoloGroupIds: ReadonlySet<string>;
  effectiveSoloLayerIds: ReadonlySet<string>;
  effectiveSoloGroupIds: ReadonlySet<string>;
  forcedVisibleSoloLayerIds: ReadonlySet<string>;
  isSoloActive: boolean;
  soloCount: number;
  activeLockedReferenceImageIds: ReadonlySet<string>;
  lockedCount: number;
  hasAnyLocked: boolean;
}

export const EMPTY_LOCK_RESOLUTION: EffectiveLockResolution = {
  activeLockedLayerIds: EMPTY_STRING_SET,
  activeLockedGroupIds: EMPTY_STRING_SET,
  effectiveLockedLayerIds: EMPTY_STRING_SET,
  effectiveLockedGroupIds: EMPTY_STRING_SET,
  inheritedLockedLayerIds: EMPTY_STRING_SET,
  inheritedLockedGroupIds: EMPTY_STRING_SET
};

export function createEmptyLayerViewState(): LayerViewState {
  return {
    soloLayerIds: EMPTY_STRING_SET,
    soloGroupIds: EMPTY_STRING_SET,
    lockedLayerIds: EMPTY_STRING_SET,
    lockedGroupIds: EMPTY_STRING_SET,
    lockedReferenceImageIds: EMPTY_STRING_SET
  };
}

function toggleSetMember(source: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!id) return source;
  const next = new Set(source);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next.size === 0 ? EMPTY_STRING_SET : next;
}

export function toggleSoloLayer(state: LayerViewState, id: string): LayerViewState {
  const soloLayerIds = toggleSetMember(state.soloLayerIds, id);
  return soloLayerIds === state.soloLayerIds ? state : { ...state, soloLayerIds };
}

export function toggleSoloGroup(state: LayerViewState, groupId: string): LayerViewState {
  const soloGroupIds = toggleSetMember(state.soloGroupIds, groupId);
  return soloGroupIds === state.soloGroupIds ? state : { ...state, soloGroupIds };
}

export function addSoloLayers(state: LayerViewState, ids: readonly string[]): LayerViewState {
  if (!ids.length) return state;
  let next: Set<string> | undefined;
  for (const id of ids) {
    if (!id || state.soloLayerIds.has(id)) continue;
    next ??= new Set(state.soloLayerIds);
    next.add(id);
  }
  return next ? { ...state, soloLayerIds: next } : state;
}

export function clearAllSolo(state: LayerViewState): LayerViewState {
  if (state.soloLayerIds.size === 0 && state.soloGroupIds.size === 0) return state;
  return {
    ...state,
    soloLayerIds: EMPTY_STRING_SET,
    soloGroupIds: EMPTY_STRING_SET
  };
}

export function toggleLockLayer(state: LayerViewState, id: string): LayerViewState {
  const lockedLayerIds = toggleSetMember(state.lockedLayerIds, id);
  return lockedLayerIds === state.lockedLayerIds ? state : { ...state, lockedLayerIds };
}

export function toggleLockGroup(state: LayerViewState, groupId: string): LayerViewState {
  const lockedGroupIds = toggleSetMember(state.lockedGroupIds, groupId);
  return lockedGroupIds === state.lockedGroupIds ? state : { ...state, lockedGroupIds };
}

export function toggleLockReferenceImage(state: LayerViewState, imageId: string): LayerViewState {
  const lockedReferenceImageIds = toggleSetMember(state.lockedReferenceImageIds, imageId);
  return lockedReferenceImageIds === state.lockedReferenceImageIds ? state : { ...state, lockedReferenceImageIds };
}

export function unlockAllLayers(state: LayerViewState): LayerViewState {
  if (state.lockedLayerIds.size === 0 && state.lockedGroupIds.size === 0 && state.lockedReferenceImageIds.size === 0) {
    return state;
  }
  return {
    ...state,
    lockedLayerIds: EMPTY_STRING_SET,
    lockedGroupIds: EMPTY_STRING_SET,
    lockedReferenceImageIds: EMPTY_STRING_SET
  };
}

function collectDescendantGroupIds(groupTree: GroupTreeIndex, rootGroupId: string, target: Set<string>): void {
  const stack: string[] = [rootGroupId];
  const seen = new Set<string>([rootGroupId]);
  while (stack.length) {
    const currentId = stack.pop();
    if (!currentId) continue;
    const group = groupTree.byId.get(currentId);
    if (!group) continue;
    for (const member of groupTree.members(group)) {
      if (member.type !== 'group' || seen.has(member.id) || !groupTree.byId.has(member.id)) continue;
      seen.add(member.id);
      target.add(member.id);
      stack.push(member.id);
    }
  }
}

interface IdMembership {
  has(id: string): boolean;
}

function createValidLayerMembership(decorations: DecorationLayer[]): IdMembership {
  const index = layerIndex(decorations);
  return {
    has: (id: string) => id === HEAD_LAYER_ID || index.has(id)
  };
}

function pruneToSet(source: ReadonlySet<string>, valid: IdMembership): ReadonlySet<string> {
  if (source.size === 0) return EMPTY_STRING_SET;
  let allValid = true;
  for (const id of source) {
    if (!valid.has(id)) {
      allValid = false;
      break;
    }
  }
  if (allValid) return source;
  const pruned = new Set<string>();
  for (const id of source) {
    if (valid.has(id)) pruned.add(id);
  }
  return pruned.size === 0 ? EMPTY_STRING_SET : pruned;
}

function resolveLocksWithIndex(
  validLayerIds: IdMembership,
  groupTree: GroupTreeIndex,
  state: Pick<LayerViewState, 'lockedLayerIds' | 'lockedGroupIds'>
): EffectiveLockResolution {
  if (state.lockedLayerIds.size === 0 && state.lockedGroupIds.size === 0) {
    return EMPTY_LOCK_RESOLUTION;
  }

  const activeLockedLayerIds = pruneToSet(state.lockedLayerIds, validLayerIds);
  const activeLockedGroupIds = pruneToSet(state.lockedGroupIds, groupTree.byId);

  if (activeLockedLayerIds.size === 0 && activeLockedGroupIds.size === 0) {
    return EMPTY_LOCK_RESOLUTION;
  }

  if (activeLockedGroupIds.size === 0) {
    return {
      activeLockedLayerIds,
      activeLockedGroupIds: EMPTY_STRING_SET,
      effectiveLockedLayerIds: activeLockedLayerIds,
      effectiveLockedGroupIds: EMPTY_STRING_SET,
      inheritedLockedLayerIds: EMPTY_STRING_SET,
      inheritedLockedGroupIds: EMPTY_STRING_SET
    };
  }

  const effectiveLockedLayerIds = new Set<string>(activeLockedLayerIds);
  const effectiveLockedGroupIds = new Set<string>(activeLockedGroupIds);
  const inheritedLockedLayerIds = new Set<string>();
  const inheritedLockedGroupIds = new Set<string>();

  for (const groupId of activeLockedGroupIds) {
    const childGroups = new Set<string>();
    collectDescendantGroupIds(groupTree, groupId, childGroups);
    for (const childGroupId of childGroups) {
      effectiveLockedGroupIds.add(childGroupId);
      if (!activeLockedGroupIds.has(childGroupId)) {
        inheritedLockedGroupIds.add(childGroupId);
      }
    }
    for (const layerId of groupTree.descendantLayerIds(groupId)) {
      if (!validLayerIds.has(layerId)) continue;
      effectiveLockedLayerIds.add(layerId);
      if (!activeLockedLayerIds.has(layerId)) {
        inheritedLockedLayerIds.add(layerId);
      }
    }
  }

  return {
    activeLockedLayerIds,
    activeLockedGroupIds,
    effectiveLockedLayerIds,
    effectiveLockedGroupIds,
    inheritedLockedLayerIds: inheritedLockedLayerIds.size === 0 ? EMPTY_STRING_SET : inheritedLockedLayerIds,
    inheritedLockedGroupIds: inheritedLockedGroupIds.size === 0 ? EMPTY_STRING_SET : inheritedLockedGroupIds
  };
}

export function resolveEffectiveLocksForRole(
  role: Pick<RoleDocument, 'decorations' | 'groups'>,
  state: Pick<LayerViewState, 'lockedLayerIds' | 'lockedGroupIds'>
): EffectiveLockResolution {
  if (state.lockedLayerIds.size === 0 && state.lockedGroupIds.size === 0) {
    return EMPTY_LOCK_RESOLUTION;
  }
  const validLayerIds = createValidLayerMembership(role.decorations);
  const groupTree = createGroupTreeIndex(role.groups ?? []);
  return resolveLocksWithIndex(validLayerIds, groupTree, state);
}

export function groupContainsLockedDescendant(
  groups: readonly DecorationGroup[] | undefined,
  groupId: string,
  lockedLayerIds?: ReadonlySet<string>,
  lockedGroupIds?: ReadonlySet<string>
): boolean {
  if (!groups?.length) return false;
  const hasLockedLayers = Boolean(lockedLayerIds?.size);
  const hasLockedGroups = Boolean(lockedGroupIds?.size);
  if (!hasLockedLayers && !hasLockedGroups) return false;
  const groupTree = createGroupTreeIndex(groups as DecorationGroup[]);
  if (!groupTree.byId.has(groupId)) return false;
  if (lockedLayerIds?.size) {
    for (const layerId of groupTree.descendantLayerIds(groupId)) {
      if (lockedLayerIds.has(layerId)) return true;
    }
  }
  if (lockedGroupIds?.size) {
    const childGroups = new Set<string>();
    collectDescendantGroupIds(groupTree, groupId, childGroups);
    for (const childGroupId of childGroups) {
      if (lockedGroupIds.has(childGroupId)) return true;
    }
  }
  return false;
}

export function ancestorGroupIdsWithLockedDescendants(
  groups: readonly DecorationGroup[] | undefined,
  lockedLayerIds?: ReadonlySet<string>,
  lockedGroupIds?: ReadonlySet<string>
): ReadonlySet<string> {
  if (!groups?.length) return EMPTY_STRING_SET;
  const hasLockedLayers = Boolean(lockedLayerIds?.size);
  const hasLockedGroups = Boolean(lockedGroupIds?.size);
  if (!hasLockedLayers && !hasLockedGroups) return EMPTY_STRING_SET;
  const groupTree = createGroupTreeIndex(groups as DecorationGroup[]);
  const parentGroupByChildGroup = new Map<string, string>();
  const directParentByLayer = new Map<string, string>();
  for (const group of groupTree.byId.values()) {
    for (const member of groupTree.members(group)) {
      if (member.type === 'group') {
        if (!parentGroupByChildGroup.has(member.id)) parentGroupByChildGroup.set(member.id, group.id);
      } else if (!directParentByLayer.has(member.id)) {
        directParentByLayer.set(member.id, group.id);
      }
    }
  }
  const ancestors = new Set<string>();
  const markAncestors = (startGroupId: string | undefined) => {
    let cursor = startGroupId;
    while (cursor && !ancestors.has(cursor)) {
      ancestors.add(cursor);
      cursor = parentGroupByChildGroup.get(cursor);
    }
  };
  if (hasLockedLayers && lockedLayerIds) {
    for (const layerId of lockedLayerIds) {
      markAncestors(directParentByLayer.get(layerId));
    }
  }
  if (hasLockedGroups && lockedGroupIds) {
    for (const groupId of lockedGroupIds) {
      markAncestors(parentGroupByChildGroup.get(groupId));
    }
  }
  return ancestors.size === 0 ? EMPTY_STRING_SET : ancestors;
}

export function resolveLayerViewState(
  role: RoleDocument,
  state: LayerViewState,
  referenceImages?: readonly Pick<ReferenceImageLayer, 'id'>[],
  precomputedLocks?: EffectiveLockResolution
): ResolvedLayerViewState {
  const hasAnyState =
    state.soloLayerIds.size > 0 ||
    state.soloGroupIds.size > 0 ||
    state.lockedLayerIds.size > 0 ||
    state.lockedGroupIds.size > 0 ||
    state.lockedReferenceImageIds.size > 0;

  if (!hasAnyState) {
    return {
      ...EMPTY_LOCK_RESOLUTION,
      activeSoloLayerIds: EMPTY_STRING_SET,
      activeSoloGroupIds: EMPTY_STRING_SET,
      effectiveSoloLayerIds: EMPTY_STRING_SET,
      effectiveSoloGroupIds: EMPTY_STRING_SET,
      forcedVisibleSoloLayerIds: EMPTY_STRING_SET,
      isSoloActive: false,
      soloCount: 0,
      activeLockedReferenceImageIds: EMPTY_STRING_SET,
      lockedCount: 0,
      hasAnyLocked: false
    };
  }

  const hasSoloState = state.soloLayerIds.size > 0 || state.soloGroupIds.size > 0;
  const needsGraph = hasSoloState || !precomputedLocks;
  const validLayerIds = needsGraph ? createValidLayerMembership(role.decorations) : EMPTY_STRING_SET;
  const groups: DecorationGroup[] = role.groups ?? [];
  const groupTree = needsGraph ? createGroupTreeIndex(groups) : null;
  const locks = precomputedLocks ?? (groupTree ? resolveLocksWithIndex(validLayerIds, groupTree, state) : EMPTY_LOCK_RESOLUTION);

  const activeSoloLayerIds = hasSoloState ? pruneToSet(state.soloLayerIds, validLayerIds) : EMPTY_STRING_SET;
  const activeSoloGroupIds = hasSoloState && groupTree ? pruneToSet(state.soloGroupIds, groupTree.byId) : EMPTY_STRING_SET;
  const isSoloActive = activeSoloLayerIds.size > 0 || activeSoloGroupIds.size > 0;

  let effectiveSoloLayerIds: ReadonlySet<string> = activeSoloLayerIds;
  let effectiveSoloGroupIds: ReadonlySet<string> = activeSoloGroupIds;
  let forcedVisibleSoloLayerIds: ReadonlySet<string> = activeSoloLayerIds;

  if (activeSoloGroupIds.size > 0 && groupTree) {
    const nextEffectiveLayers = new Set<string>(activeSoloLayerIds);
    const nextEffectiveGroups = new Set<string>(activeSoloGroupIds);
    const nextForcedVisible = new Set<string>(activeSoloLayerIds);

    for (const groupId of activeSoloGroupIds) {
      const group = groupTree.byId.get(groupId);
      const forceGroupVisible = group?.visible === false;
      const childGroups = new Set<string>();
      collectDescendantGroupIds(groupTree, groupId, childGroups);
      for (const childGroupId of childGroups) {
        nextEffectiveGroups.add(childGroupId);
      }
      for (const layerId of groupTree.descendantLayerIds(groupId)) {
        if (!validLayerIds.has(layerId)) continue;
        nextEffectiveLayers.add(layerId);
        if (forceGroupVisible) {
          nextForcedVisible.add(layerId);
        }
      }
    }

    effectiveSoloLayerIds = nextEffectiveLayers;
    effectiveSoloGroupIds = nextEffectiveGroups;
    forcedVisibleSoloLayerIds = nextForcedVisible.size === 0 ? EMPTY_STRING_SET : nextForcedVisible;
  }

  let activeLockedReferenceImageIds: ReadonlySet<string> = EMPTY_STRING_SET;
  if (state.lockedReferenceImageIds.size > 0 && referenceImages?.length) {
    const validImageIds = new Set(referenceImages.map(image => image.id));
    activeLockedReferenceImageIds = pruneToSet(state.lockedReferenceImageIds, validImageIds);
  }

  const soloCount = activeSoloLayerIds.size + activeSoloGroupIds.size;
  const lockedCount = locks.activeLockedLayerIds.size + locks.activeLockedGroupIds.size + activeLockedReferenceImageIds.size;

  return {
    ...locks,
    activeSoloLayerIds,
    activeSoloGroupIds,
    effectiveSoloLayerIds,
    effectiveSoloGroupIds,
    forcedVisibleSoloLayerIds,
    isSoloActive,
    soloCount,
    activeLockedReferenceImageIds,
    lockedCount,
    hasAnyLocked: lockedCount > 0
  };
}

interface SoloMaskCacheEntry {
  base: DecorationLayer[];
  forced: ReadonlySet<string>;
  masked: DecorationLayer[];
  hasDifference: boolean;
}

const soloMaskCache = new WeakMap<ReadonlySet<string>, SoloMaskCacheEntry>();

function maskedDecorationForSolo(
  deco: DecorationLayer,
  effectiveSoloLayerIds: ReadonlySet<string>,
  forcedVisibleSoloLayerIds: ReadonlySet<string>
): DecorationLayer {
  const nextVisible = effectiveSoloLayerIds.has(deco.id) ? (forcedVisibleSoloLayerIds.has(deco.id) ? true : deco.visible) : false;
  return nextVisible === deco.visible ? deco : { ...deco, visible: nextVisible };
}

export function applySoloVisibilityToRole(
  role: RoleDocument,
  resolved: Pick<ResolvedLayerViewState, 'isSoloActive' | 'effectiveSoloLayerIds' | 'forcedVisibleSoloLayerIds'>
): RoleDocument {
  if (!resolved.isSoloActive) return role;

  const { effectiveSoloLayerIds, forcedVisibleSoloLayerIds } = resolved;
  const cached = soloMaskCache.get(effectiveSoloLayerIds);
  let nextDecorations: RoleDocument['decorations'] | undefined;
  let resolvedFromCache = false;

  if (cached && cached.forced === forcedVisibleSoloLayerIds) {
    if (cached.base === role.decorations) {
      nextDecorations = cached.hasDifference ? cached.masked : undefined;
      resolvedFromCache = true;
    } else if (cached.base.length === role.decorations.length) {
      const sparseChanges = decorationTransformsBetween(cached.base, role.decorations);
      if (sparseChanges?.every(i => i >= 0 && i < role.decorations.length && cached.base[i]?.id === role.decorations[i]?.id)) {
        const updates = new Map<number, DecorationLayer>();
        const actualChanged: number[] = [];
        let changedMaskDelta = false;
        for (const i of sparseChanges) {
          const deco = role.decorations[i];
          const masked = maskedDecorationForSolo(deco, effectiveSoloLayerIds, forcedVisibleSoloLayerIds);
          if (masked !== deco) changedMaskDelta = true;
          if (masked !== cached.masked[i]) {
            updates.set(i, masked);
            actualChanged.push(i);
          }
        }
        const hasDifference = cached.hasDifference || changedMaskDelta;
        let updatedMasked: DecorationLayer[];
        if (!hasDifference) {
          updatedMasked = role.decorations;
        } else if (updates.size > 0) {
          updatedMasked = updateDecorationArray(cached.masked, updates);
          rememberDecorationTransforms(cached.masked, updatedMasked, actualChanged);
        } else {
          updatedMasked = cached.masked;
        }
        nextDecorations = hasDifference ? updatedMasked : undefined;
        soloMaskCache.set(effectiveSoloLayerIds, {
          base: role.decorations,
          forced: forcedVisibleSoloLayerIds,
          masked: updatedMasked,
          hasDifference
        });
        resolvedFromCache = true;
      }
    }
  }

  if (!resolvedFromCache) {
    const changedIndices: number[] = [];
    for (let i = 0; i < role.decorations.length; i += 1) {
      const deco = role.decorations[i];
      const masked = maskedDecorationForSolo(deco, effectiveSoloLayerIds, forcedVisibleSoloLayerIds);
      if (masked !== deco) {
        nextDecorations ??= role.decorations.slice();
        nextDecorations[i] = masked;
        changedIndices.push(i);
      }
    }
    if (nextDecorations) {
      rememberDecorationTransforms(role.decorations, nextDecorations, changedIndices);
    }
    soloMaskCache.set(effectiveSoloLayerIds, {
      base: role.decorations,
      forced: forcedVisibleSoloLayerIds,
      masked: nextDecorations ?? role.decorations,
      hasDifference: Boolean(nextDecorations)
    });
  }

  const headVisible = role.headLayer.visible !== false;
  const nextHeadVisible = effectiveSoloLayerIds.has(HEAD_LAYER_ID) ? (forcedVisibleSoloLayerIds.has(HEAD_LAYER_ID) ? true : headVisible) : false;
  const headChanged = nextHeadVisible !== headVisible;

  if (!nextDecorations && !headChanged) return role;

  return {
    ...role,
    decorations: nextDecorations ?? role.decorations,
    headLayer: headChanged ? { ...role.headLayer, visible: nextHeadVisible } : role.headLayer
  };
}
