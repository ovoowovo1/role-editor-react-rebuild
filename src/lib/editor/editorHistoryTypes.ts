import { EDITOR_HISTORY_LIMIT } from '../../constants/editor';
import type { BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { PinOutlineDraft } from '../../types/pinOutline';
import type { DecorationGroup, DecorationLayer, HeadLayerTransform, RoleDocument, RolePartFrames, RolePartScales, RoleParts } from '../../types/role';
import type { LayerViewState } from './layerViewState';
import type { ReferenceImageHistorySnapshot } from './referenceImageModel';

export const HISTORY_LIMIT = EDITOR_HISTORY_LIMIT;

export interface HistoryValueChange<T> {
  before: T;
  after: T;
}

export interface HistoryIdPool {
  ids: string[];
  indexById: Map<string, number>;
}

export interface DecorationLayerFieldPatch {
  index: number;
  before: Partial<Omit<DecorationLayer, 'id' | 'visible'>>;
  after: Partial<Omit<DecorationLayer, 'id' | 'visible'>>;
}

export interface DecorationPresencePatch {
  index: number;
  before: DecorationLayer | null;
  after: DecorationLayer | null;
}

export interface CompactVisibilityPatch {
  indices: Uint32Array;
  before: Uint8Array;
  after: Uint8Array;
}

export interface GroupFieldPatch {
  index: number;
  before: Partial<Omit<DecorationGroup, 'id'>>;
  after: Partial<Omit<DecorationGroup, 'id'>>;
}

export interface GroupPresencePatch {
  index: number;
  before: DecorationGroup | null;
  after: DecorationGroup | null;
}

export interface RoleHistoryPatch {
  idPool: HistoryIdPool;
  schemaVersion?: HistoryValueChange<number>;
  name?: HistoryValueChange<string>;
  camp?: HistoryValueChange<string>;
  gender?: HistoryValueChange<RoleDocument['gender']>;
  positionRange?: HistoryValueChange<RoleDocument['positionRange']>;
  parts?: HistoryValueChange<RoleParts>;
  partFrames?: HistoryValueChange<RolePartFrames>;
  partScales?: HistoryValueChange<RolePartScales>;
  layerOrder?: HistoryValueChange<Uint32Array>;
  updatedAt?: HistoryValueChange<string>;
  headLayer: Partial<{
    [K in keyof HeadLayerTransform]: HistoryValueChange<HeadLayerTransform[K]>;
  }>;
  decorations: {
    fields: DecorationLayerFieldPatch[];
    presence: DecorationPresencePatch[];
    visibility: CompactVisibilityPatch | null;
    order: { before: Uint32Array; after: Uint32Array } | null;
  };
  groups: {
    fields: GroupFieldPatch[];
    presence: GroupPresencePatch[];
    order: { before: Uint32Array; after: Uint32Array } | null;
  };
}

export interface DecorationTransformTarget {
  id: string;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
}

export interface RoleHistoryEntry {
  kind: 'patch';
  patch: RoleHistoryPatch;
  selectionIds?: string[];
  inverseSelectionIds?: string[];
}

export type LocalHistoryEntry = RoleHistoryEntry;

export interface RoleCrdtHistoryEntry {
  domain: 'role-crdt';
  txId: string;
  selectionIds?: string[];
  inverseSelectionIds?: string[];
}

export type GlobalHistoryLeafEntry =
  | { domain: 'role'; entry: RoleHistoryEntry }
  | RoleCrdtHistoryEntry
  | {
      domain: 'reference-image';
      before: ReferenceImageHistorySnapshot;
      after: ReferenceImageHistorySnapshot;
      preserveLayerOrder?: boolean;
    }
  | { domain: 'pin-outline'; before: PinOutlineDraft; after: PinOutlineDraft }
  | { domain: 'black-area-fill'; before: BlackAreaFillDraft; after: BlackAreaFillDraft }
  | { domain: 'layer-view'; before: LayerViewState; after: LayerViewState };

export type GlobalHistoryEntry = GlobalHistoryLeafEntry | { domain: 'composite'; entries: GlobalHistoryLeafEntry[] };

function sameRecord<T, K extends keyof T>(a: T, b: T, keys: readonly K[]): boolean {
  return keys.every(key => a[key] === b[key]);
}

function sameMembers(a: DecorationGroup['members'], b: DecorationGroup['members']): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((member, index) => member.type === b[index].type && member.id === b[index].id);
}

function sameDecoration(a: DecorationLayer, b: DecorationLayer): boolean {
  // Hot for equality checks on big roles. Compare the same fields in order
  // without constructing a key array/callback for every layer. Keep strict
  // comparison even when records share identity (e.g. malformed NaN input).
  return (
    a.id === b.id &&
    a.code === b.code &&
    a.assetId === b.assetId &&
    a.name === b.name &&
    a.x === b.x &&
    a.y === b.y &&
    a.scaleX === b.scaleX &&
    a.scaleY === b.scaleY &&
    a.rotation === b.rotation &&
    a.visible === b.visible &&
    a.opacity === b.opacity
  );
}

function sameGroup(a: DecorationGroup, b: DecorationGroup): boolean {
  return a.id === b.id && a.name === b.name && a.visible === b.visible && sameMembers(a.members, b.members);
}

function sameHead(a: RoleDocument['headLayer'], b: RoleDocument['headLayer']): boolean {
  return sameRecord(a, b, ['x', 'y', 'scaleX', 'scaleY', 'rotation', 'visible', 'opacity']);
}

function sameParts(a: RoleDocument['parts'], b: RoleDocument['parts']): boolean {
  return sameRecord(a, b, ['head', 'hand', 'foot', 'cape']);
}

function sameFrames(a: RoleDocument['partFrames'], b: RoleDocument['partFrames']): boolean {
  return sameRecord(a, b, ['head', 'hand', 'foot', 'cape']);
}

function sameScales(a: RoleDocument['partScales'], b: RoleDocument['partScales']): boolean {
  return sameRecord(a, b, ['head', 'hand', 'foot', 'cape']);
}

export function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Compares persisted role fields while intentionally ignoring updatedAt. */
export function sameRole(a: RoleDocument, b: RoleDocument): boolean {
  if (a === b) return true;
  if (a.schemaVersion !== b.schemaVersion || a.name !== b.name || a.camp !== b.camp || a.gender !== b.gender) return false;
  if (a.positionRange !== b.positionRange || !sameStringArray(a.layerOrder, b.layerOrder)) return false;
  if (!sameParts(a.parts, b.parts) || !sameFrames(a.partFrames, b.partFrames) || !sameScales(a.partScales, b.partScales)) return false;
  if (!sameHead(a.headLayer, b.headLayer)) return false;
  if (a.decorations.length !== b.decorations.length || !a.decorations.every((item, index) => sameDecoration(item, b.decorations[index]))) return false;
  const aGroups = a.groups ?? [];
  const bGroups = b.groups ?? [];
  return aGroups.length === bGroups.length && aGroups.every((group, index) => sameGroup(group, bGroups[index]));
}
