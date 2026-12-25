import { HEAD_LAYER_ID } from '../../constants/layers';
import type { GenderCode, ImportResult, RoleDocument, SerializedLayerViewState } from '../../types/role';
import { layerIdsForRole } from '../editor/layerOrdering';
import { normalizeLegacyDecoGroupsWithCollapsed } from './legacyDecoGroups';
import { asStrictInteger } from './rawInput';

interface LegacyCampGender {
  camp: string;
  gender: GenderCode;
}

type LegacyPayload = Record<string, unknown>;

const CAMP_GENDER_BY_LEGACY_DR: Record<number, LegacyCampGender> = {
  0: { camp: 'skydow', gender: 'male' },
  1: { camp: 'skydow', gender: 'female' },
  4: { camp: 'royal', gender: 'male' },
  5: { camp: 'royal', gender: 'female' },
  8: { camp: 'third', gender: 'male' },
  9: { camp: 'third', gender: 'female' },
  13: { camp: 'civil', gender: 'male' },
  14: { camp: 'civil', gender: 'female' }
};

function asRecord(value: unknown): LegacyPayload | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as LegacyPayload : null;
}

function readPath(root: unknown, path: string[]): unknown {
  let current: unknown = root;
  for (const key of path) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[key];
  }
  return current;
}

export function getLegacyCampGender(payload: unknown): LegacyCampGender | null {
  const rawDr = readPath(payload, ['data', 'dr']) ?? readPath(payload, ['dr']);
  const dr = asStrictInteger(rawDr);
  if (dr === null) return null;
  return CAMP_GENDER_BY_LEGACY_DR[dr] ?? null;
}

function normalizeLegacyEditorView(raw: unknown, role: RoleDocument): SerializedLayerViewState | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;

  const bottomFirstDecoIds = layerIdsForRole(role).reverse().filter((id) => id !== HEAD_LAYER_ID);
  const validGroupIds = new Set((role.groups ?? []).map((group) => group.id));

  const readLayerIds = (indicesRaw: unknown, includeHead: unknown): string[] => {
    const ids: string[] = [];
    const seen = new Set<string>();
    if (includeHead === true) {
      ids.push(HEAD_LAYER_ID);
      seen.add(HEAD_LAYER_ID);
    }
    if (Array.isArray(indicesRaw)) {
      for (const value of indicesRaw) {
        const idx = asStrictInteger(value);
        if (idx === null || idx < 0 || idx >= bottomFirstDecoIds.length) continue;
        const id = bottomFirstDecoIds[idx];
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }
    return ids;
  };

  const readGroupIds = (groupsRaw: unknown): string[] => {
    if (!Array.isArray(groupsRaw)) return [];
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const value of groupsRaw) {
      if (typeof value !== 'string' || !validGroupIds.has(value) || seen.has(value)) continue;
      seen.add(value);
      ids.push(value);
    }
    return ids;
  };

  const soloLayerIds = readLayerIds(record.soloItemIndices, record.soloHead);
  const soloGroupIds = readGroupIds(record.soloGroupIds);
  const lockedLayerIds = readLayerIds(record.lockedItemIndices, record.lockedHead);
  const lockedGroupIds = readGroupIds(record.lockedGroupIds);

  if (!soloLayerIds.length && !soloGroupIds.length && !lockedLayerIds.length && !lockedGroupIds.length) {
    return undefined;
  }

  return {
    soloLayerIds,
    soloGroupIds,
    lockedLayerIds,
    lockedGroupIds
  };
}

export function applyLegacyPayloadMetadata(
  result: ImportResult,
  payload: unknown,
  options: { preserveExistingGroups?: boolean } = {}
): ImportResult {
  const rawGroups = options.preserveExistingGroups
    ? undefined
    : (
        readPath(payload, ['decoGroups']) ??
        readPath(payload, ['data', 'decoGroups']) ??
        readPath(payload, ['data', 'cr', 'decoGroups'])
      );
  const { groups, collapsedGroupIds } = rawGroups
    ? normalizeLegacyDecoGroupsWithCollapsed(rawGroups, result.role)
    : { groups: [], collapsedGroupIds: [] };
  const campGender = getLegacyCampGender(payload);
  const nextCollapsedGroupIds = groups.length ? collapsedGroupIds : result.collapsedGroupIds;
  const nextRole: RoleDocument = {
    ...result.role,
    ...(campGender ? { camp: campGender.camp, gender: campGender.gender } : {}),
    ...(groups.length ? { groups } : {})
  };
  const rawEditorView =
    readPath(payload, ['editorView']) ??
    readPath(payload, ['data', 'editorView']);
  const layerViewState = normalizeLegacyEditorView(rawEditorView, nextRole) ?? result.layerViewState;

  return {
    ...result,
    ...(nextCollapsedGroupIds?.length ? { collapsedGroupIds: nextCollapsedGroupIds } : {}),
    ...(layerViewState ? { layerViewState } : {}),
    role: nextRole
  };
}
