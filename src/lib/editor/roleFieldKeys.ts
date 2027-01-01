import type {
  DecorationGroup,
  DecorationLayer,
  HeadLayerTransform,
  RoleDocument,
  RolePartFrames,
  RoleParts,
  RolePartScales
} from '../../types/role';
import type { HistoryValueChange, RoleHistoryPatch } from './editorHistoryTypes';

export const DECORATION_FIELD_KEYS = [
  'code',
  'assetId',
  'name',
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotation',
  'opacity'
] as const satisfies readonly (keyof Omit<DecorationLayer, 'id' | 'visible'>)[];

export type DecorationNonVisibleKey = (typeof DECORATION_FIELD_KEYS)[number];

export const GROUP_FIELD_KEYS = ['name', 'members', 'visible'] as const;
export type GroupFieldKey = (typeof GROUP_FIELD_KEYS)[number];

export const HEAD_LAYER_KEYS = [
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotation',
  'visible',
  'opacity'
] as const satisfies readonly (keyof HeadLayerTransform)[];

export type HeadLayerKey = (typeof HEAD_LAYER_KEYS)[number];

export function rolePartsEqual(a: RoleParts, b: RoleParts): boolean {
  return a.head === b.head && a.hand === b.hand && a.foot === b.foot && a.cape === b.cape;
}

export function rolePartNumbersEqual(
  a: RolePartFrames | RolePartScales,
  b: RolePartFrames | RolePartScales
): boolean {
  return a.head === b.head && a.hand === b.hand && a.foot === b.foot && a.cape === b.cape;
}

export function setDecorationField<K extends DecorationNonVisibleKey>(
  target: Partial<Omit<DecorationLayer, 'id' | 'visible'>>,
  key: K,
  value: DecorationLayer[K]
): void {
  target[key] = value;
}

export function setHeadLayerPatchField<K extends HeadLayerKey>(
  target: RoleHistoryPatch['headLayer'],
  key: K,
  before: HeadLayerTransform[K],
  after: HeadLayerTransform[K]
): void {
  const entry: HistoryValueChange<HeadLayerTransform[K]> = { before, after };
  (target as Record<HeadLayerKey, HistoryValueChange<HeadLayerTransform[HeadLayerKey]> | undefined>)[key] = entry;
}

export function setHeadLayerValue<K extends HeadLayerKey>(
  target: HeadLayerTransform,
  key: K,
  value: HeadLayerTransform[K]
): void {
  target[key] = value;
}

export function applyHeadLayerPatchValues(
  base: HeadLayerTransform,
  patch: RoleHistoryPatch['headLayer'],
  direction: 'before' | 'after'
): HeadLayerTransform {
  const next: HeadLayerTransform = { ...base };
  for (const key of HEAD_LAYER_KEYS) {
    const change = patch[key];
    if (!change) continue;
    const value = direction === 'before' ? change.before : change.after;
    setHeadLayerValue(next, key, value);
  }
  return next;
}

export function diffRoleMetaIntoPatch(
  before: RoleDocument,
  after: RoleDocument,
  patch: RoleHistoryPatch
): boolean {
  let changed = false;
  if (before.schemaVersion !== after.schemaVersion) {
    patch.schemaVersion = { before: before.schemaVersion, after: after.schemaVersion };
    changed = true;
  }
  if (before.name !== after.name) {
    patch.name = { before: before.name, after: after.name };
    changed = true;
  }
  if (before.camp !== after.camp) {
    patch.camp = { before: before.camp, after: after.camp };
    changed = true;
  }
  if (before.gender !== after.gender) {
    patch.gender = { before: before.gender, after: after.gender };
    changed = true;
  }
  if (before.positionRange !== after.positionRange) {
    patch.positionRange = { before: before.positionRange, after: after.positionRange };
    changed = true;
  }
  if (!rolePartsEqual(before.parts, after.parts)) {
    patch.parts = { before: { ...before.parts }, after: { ...after.parts } };
    changed = true;
  }
  if (!rolePartNumbersEqual(before.partFrames, after.partFrames)) {
    patch.partFrames = { before: { ...before.partFrames }, after: { ...after.partFrames } };
    changed = true;
  }
  if (!rolePartNumbersEqual(before.partScales, after.partScales)) {
    patch.partScales = { before: { ...before.partScales }, after: { ...after.partScales } };
    changed = true;
  }
  return changed;
}

export function diffHeadLayerIntoPatch(
  before: HeadLayerTransform,
  after: HeadLayerTransform,
  patch: RoleHistoryPatch
): boolean {
  let changed = false;
  for (const key of HEAD_LAYER_KEYS) {
    if (before[key] !== after[key]) {
      setHeadLayerPatchField(patch.headLayer, key, before[key], after[key]);
      changed = true;
    }
  }
  return changed;
}

export function diffDecorationNonVisibleFields(
  before: DecorationLayer,
  after: DecorationLayer
): {
  before: Partial<Omit<DecorationLayer, 'id' | 'visible'>>;
  after: Partial<Omit<DecorationLayer, 'id' | 'visible'>>;
} | null {
  let beforeFields: Partial<Omit<DecorationLayer, 'id' | 'visible'>> | undefined;
  let afterFields: Partial<Omit<DecorationLayer, 'id' | 'visible'>> | undefined;
  for (const key of DECORATION_FIELD_KEYS) {
    if (before[key] !== after[key]) {
      beforeFields ??= {};
      afterFields ??= {};
      setDecorationField(beforeFields, key, before[key]);
      setDecorationField(afterFields, key, after[key]);
    }
  }
  return beforeFields && afterFields ? { before: beforeFields, after: afterFields } : null;
}

export function setGroupPatchField<K extends GroupFieldKey>(
  target: Partial<Omit<DecorationGroup, 'id'>>,
  group: DecorationGroup,
  key: K
): void {
  if (key === 'members') {
    target.members = group.members.map((member) => ({ ...member }));
  } else {
    target[key] = group[key];
  }
}

export function applyGroupPatchFields(
  group: DecorationGroup,
  fields: Partial<Omit<DecorationGroup, 'id'>>
): DecorationGroup {
  const next: DecorationGroup = { ...group };
  if ('name' in fields && fields.name !== undefined) next.name = fields.name;
  if ('visible' in fields && fields.visible !== undefined) next.visible = fields.visible;
  if ('members' in fields && fields.members !== undefined) {
    next.members = fields.members.map((member) => ({ ...member }));
  }
  return next;
}

export function pickHistoryValue<T>(change: HistoryValueChange<T>, direction: 'before' | 'after'): T {
  return direction === 'before' ? change.before : change.after;
}
