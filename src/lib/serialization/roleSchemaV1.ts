import { createDefaultRole, findOptionByCode, normalizeCampCode, partOptions } from '../../mock/options';
import { DEFAULT_POSITION_RANGE, MAX_POSITION_RANGE } from '../../constants/editor';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { BodyPartTab, DecorationLayer, GenderCode, HeadLayerTransform, PartOption, RoleDocument, RolePartFrames, RolePartScales } from '../../types/role';
import { clamp, createId, safeNumber } from '../math';
import { buildLayerOrder, normalizeLayerOrder, syncDecorationsWithLayerOrder } from '../editor/layerOrdering';
import { normalizeLegacyDecoGroupsWithCollapsed } from './legacyDecoGroups';
import { BODY_PART_TABS, defaultPartFrames, defaultPartScales, getPartFrame, sanitizePartFrame, sanitizePartScale } from '../runtime/twlibPartRuntime';
import { defaultHeadLayer, isMissingDecoAssetId, makeMissingDecoAssetId, normalizeHeadLayerIndex, readImportedScales, readRotationDegrees, rememberLegacyDecorationRotation } from './roleSerializationLegacy';
import { asArray, asFiniteNumberOrNull, asRecord, asString, readProperty } from './rawInput';
interface PartSelection {
  id: string;
  frame: number;
  scale: number;
}

export function resolvePart(tab: BodyPartTab, raw: unknown, fallbackScale = 1): PartSelection {
  const rawRecord = asRecord(raw);
  const frameValue = readProperty(rawRecord, 'f') ?? readProperty(rawRecord, 'frame') ?? raw;
  const code = String(frameValue ?? '');
  const option = findOptionByCode(tab, code) ?? partOptions[tab][0];
  const frame = getPartFrame(option) ?? sanitizePartFrame(tab, frameValue);
  const scale = rawRecord
    ? sanitizePartScale(readProperty(rawRecord, 's') ?? readProperty(rawRecord, 'scale'), fallbackScale)
    : fallbackScale;

  return { id: option.id, frame, scale };
}

function resolveDecoOption(code: unknown): PartOption | null {
  const normalized = String(code ?? '').trim();
  if (!normalized) return null;
  return findOptionByCode('deco', normalized) ?? null;
}

function readHeadScaleFields(input: unknown, fallbackScale: number): { scaleX: number; scaleY: number } {
  const inputRecord = asRecord(input);
  const scaleRecord = asRecord(readProperty(inputRecord, 'scale'));
  return readImportedScales(
    readProperty(scaleRecord, 'x') ?? readProperty(inputRecord, 'scaleX') ?? readProperty(inputRecord, 'sx'),
    readProperty(scaleRecord, 'y') ?? readProperty(inputRecord, 'scaleY') ?? readProperty(inputRecord, 'sy'),
    fallbackScale
  );
}

export function readHeadLayer(input: unknown, fallbackScale = 1): HeadLayerTransform {
  const inputRecord = asRecord(input);
  if (!inputRecord) return defaultHeadLayer(fallbackScale);
  const position = asRecord(readProperty(inputRecord, 'position'));
  const { scaleX, scaleY } = readHeadScaleFields(inputRecord, fallbackScale);
  return {
    x: safeNumber(readProperty(position, 'x') ?? readProperty(inputRecord, 'x'), 0),
    y: safeNumber(readProperty(position, 'y') ?? readProperty(inputRecord, 'y'), 0),
    scaleX,
    scaleY,
    rotation: readRotationDegrees(inputRecord),
    visible: readProperty(inputRecord, 'visible') !== false,
    opacity: clamp(safeNumber(readProperty(inputRecord, 'opacity') ?? readProperty(inputRecord, 'alpha'), 1), 0, 1)
  };
}

export function normalizeDecoration(input: unknown, index: number, seenIds?: Set<string>): DecorationLayer {
  const inputRecord = asRecord(input);
  const rawCode = readProperty(inputRecord, 'code') ?? readProperty(inputRecord, 'c') ?? readProperty(inputRecord, 'assetId');
  const code = String(rawCode ?? '').trim() || 'unknown';
  const option = resolveDecoOption(rawCode);
  const rawId = readProperty(inputRecord, 'id');
  const trimmedId = typeof rawId === 'string' ? rawId.trim() : '';
  const candidateId = trimmedId && trimmedId !== HEAD_LAYER_ID ? trimmedId : createId('deco');
  const id = seenIds && seenIds.has(candidateId) ? createId('deco') : candidateId;
  seenIds?.add(id);
  const rotation = readRotationDegrees(inputRecord);
  if (inputRecord && Object.prototype.hasOwnProperty.call(inputRecord, 'r')) {
    rememberLegacyDecorationRotation(id, readProperty(inputRecord, 'r'), rotation);
  }
  const position = asRecord(readProperty(inputRecord, 'position'));
  const scale = asRecord(readProperty(inputRecord, 'scale'));
  const { scaleX, scaleY } = readImportedScales(
    readProperty(scale, 'x') ?? readProperty(inputRecord, 'scaleX') ?? readProperty(inputRecord, 'sx'),
    readProperty(scale, 'y') ?? readProperty(inputRecord, 'scaleY') ?? readProperty(inputRecord, 'sy'),
    1
  );

  const rawAssetId = readProperty(inputRecord, 'assetId');
  const resolvedId = option?.id
    ?? (typeof rawAssetId === 'string' && !isMissingDecoAssetId(rawAssetId) ? rawAssetId : null)
    ?? makeMissingDecoAssetId(code);
  const rawName = readProperty(inputRecord, 'name');
  const resolvedName = typeof rawName === 'string'
    ? rawName
    : option
      ? `${option.label} ${index + 1}`
      : `Missing: ${code}`;

  return {
    id,
    code,
    assetId: resolvedId,
    name: resolvedName,
    x: safeNumber(readProperty(position, 'x') ?? readProperty(inputRecord, 'x'), 0),
    y: safeNumber(readProperty(position, 'y') ?? readProperty(inputRecord, 'y'), 0),
    scaleX,
    scaleY,
    rotation,
    visible: readProperty(inputRecord, 'visible') !== false,
    opacity: clamp(safeNumber(readProperty(inputRecord, 'opacity') ?? readProperty(inputRecord, 'alpha'), 1), 0, 1)
  };
}
export function normalizeGender(value: unknown, fallback: GenderCode = 'male'): GenderCode {
  if (value === true || value === 'female' || value === 'FEMALE' || value === 'f') return 'female';
  if (value === false || value === 'male' || value === 'MALE' || value === 'm') return 'male';
  return fallback;
}

export function normalizeRoleDocumentWithMeta(
  rawRole: unknown,
  envelope?: unknown
): { role: RoleDocument; collapsedGroupIds: string[] } {
  const roleRecord = asRecord(rawRole) ?? {};
  const envelopeRecord = asRecord(envelope);
  const rawCamp = readProperty(roleRecord, 'camp');
  const normalizedCamp = normalizeCampCode(typeof rawCamp === 'string' ? rawCamp : undefined);
  const base = createDefaultRole(normalizedCamp, normalizeGender(readProperty(roleRecord, 'gender')));
  const rawPartFrames = asRecord(readProperty(roleRecord, 'partFrames'));
  const rawParts = asRecord(readProperty(roleRecord, 'parts'));
  const rawPartScales = asRecord(readProperty(roleRecord, 'partScales'));
  const partFrames = { ...defaultPartFrames(), ...rawPartFrames } as RolePartFrames;
  const partScales = { ...defaultPartScales(), ...rawPartScales } as RolePartScales;
  const parts = { ...base.parts, ...rawParts };

  BODY_PART_TABS.forEach((tab) => {
    const rawPart = readProperty(rawParts, tab);
    const rawFrame = readProperty(rawPartFrames, tab);
    const rawPartRecord = asRecord(rawPart);
    const rawPartCode = String(readProperty(rawPartRecord, 'f') ?? readProperty(rawPartRecord, 'frame') ?? rawPart ?? '');
    const recognizedPart = rawPart !== undefined && findOptionByCode(tab, rawPartCode) !== undefined;
    const rawTarget = recognizedPart ? rawPart : (rawFrame ?? rawPart ?? base.parts[tab]);
    const resolved = resolvePart(tab, rawTarget, defaultPartScales()[tab]);
    parts[tab] = resolved.id;
    partFrames[tab] = resolved.frame;
    partScales[tab] = sanitizePartScale(readProperty(rawPartScales, tab), resolved.scale);
  });

  const seenDecorationIds = new Set<string>();
  const rawDecorations = Array.isArray(readProperty(roleRecord, 'decorations'))
    ? asArray(readProperty(roleRecord, 'decorations')).map((item, index) => normalizeDecoration(item, index, seenDecorationIds))
    : [];
  const headLayer = readHeadLayer(readProperty(roleRecord, 'headLayer'), partScales.head);
  const rawLayerOrder = readProperty(roleRecord, 'layerOrder');
  let layerOrder: string[];
  let decorations: DecorationLayer[];
  if (Array.isArray(rawLayerOrder)) {
    const stringOrder = rawLayerOrder.filter((item): item is string => typeof item === 'string');
    layerOrder = normalizeLayerOrder(stringOrder, rawDecorations);
    decorations = syncDecorationsWithLayerOrder(rawDecorations, layerOrder);
  } else {
    const headLayerIndex = normalizeHeadLayerIndex(
      readProperty(roleRecord, 'headLayerIndex'),
      rawDecorations.length,
      rawDecorations.length
    );
    layerOrder = buildLayerOrder(rawDecorations, headLayerIndex);
    decorations = rawDecorations;
  }
  const prRaw = readProperty(roleRecord, 'positionRange');
  const prNum = asFiniteNumberOrNull(prRaw);
  const positionRange = prNum !== null && prNum > 0
    ? Math.min(prNum, MAX_POSITION_RANGE)
    : base.positionRange ?? DEFAULT_POSITION_RANGE;
  const rawName = asString(readProperty(roleRecord, 'name'), base.name);

  const roleWithoutGroups: RoleDocument = {
    ...base,
    name: rawName,
    schemaVersion: 1,
    camp: String(normalizedCamp ?? base.camp),
    gender: normalizeGender(readProperty(roleRecord, 'gender'), base.gender),
    parts,
    partFrames,
    partScales,
    layerOrder,
    headLayer,
    positionRange,
    decorations,
    groups: [],
    updatedAt: new Date().toISOString()
  };

  const { groups, collapsedGroupIds } = normalizeLegacyDecoGroupsWithCollapsed(
    readProperty(roleRecord, 'groups') ?? readProperty(envelopeRecord, 'decoGroups'),
    roleWithoutGroups
  );

  return {
    role: {
      ...roleWithoutGroups,
      groups
    },
    collapsedGroupIds
  };
}

export function normalizeRoleDocument(rawRole: unknown, envelope?: unknown): RoleDocument {
  return normalizeRoleDocumentWithMeta(rawRole, envelope).role;
}
