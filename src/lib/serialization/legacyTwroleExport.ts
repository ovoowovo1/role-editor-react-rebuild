import { gzip } from 'pako';
import { DEFAULT_LEGACY_DR } from '../../constants/legacy';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer, HeadLayerTransform, RoleDocument } from '../../types/role';
import { layerIdsForRole } from '../editor/layerOrdering';
import type { LayerViewState } from '../editor/layerViewState';
import type { RoleThumbnailCapture } from '../stage/fullRoleRenderer';
import { exportLegacyDecoGroups, type LegacyDecoGroup } from './legacyDecoGroups';
import { md5Hex } from './md5';
import { asFiniteNumberOrNull } from './rawInput';

interface LegacyCompactDecoEntry {
  c: string;
  x: number;
  y: number;
  sx: number;
  sy: number;
  r: number;
}

interface LegacyCompactRoleConfig {
  head: { f: number; s: number };
  cape: { f: number; s: number };
  hand: { f: number; s: number };
  foot: { f: number; s: number };
  deco: LegacyCompactDecoEntry[];
}

export interface LegacyTwroleThumb {
  dataUrl: string;
  pivot: {
    x: number;
    y: number;
  };
}

export interface LegacyEditorView {
  soloItemIndices?: number[];
  soloHead?: boolean;
  soloGroupIds?: string[];
  lockedItemIndices?: number[];
  lockedHead?: boolean;
  lockedGroupIds?: string[];
}

interface LegacyTwrolePayload {
  data: {
    dr: number;
    cr: LegacyCompactRoleConfig;
  };
  hash: string;
  thumb: LegacyTwroleThumb | null;
  decoGroups: LegacyDecoGroup[];
  editorView?: LegacyEditorView;
}

const TWROLE_HEADER = [0, 1] as const;

const LEGACY_DR_BY_CAMP: Record<string, number> = {
  skydow: 0,
  camp1: 0,
  '天影十字軍': 0,
  royal: 4,
  camp2: 4,
  '皇家騎士團': 4,
  third: 8,
  camp3: 8,
  '第三勢力': 8,
  civil: 13,
  camp4: 13,
  '無關陣營': 13
};

function asFiniteNumber(value: unknown, fallback: number): number {
  return asFiniteNumberOrNull(value) ?? fallback;
}

function getLegacyDr(role: RoleDocument): number {
  const baseDr = LEGACY_DR_BY_CAMP[String(role.camp ?? '').trim()] ?? DEFAULT_LEGACY_DR;
  return baseDr + (role.gender === 'female' ? 1 : 0);
}

function normalizeDegrees(value: unknown): number {
  const numeric = asFiniteNumber(value, 0);
  return ((numeric % 360) + 360) % 360;
}

function degreesToRadians(value: unknown): number {
  return (normalizeDegrees(value) * Math.PI) / 180;
}

function getPartFrame(role: RoleDocument, part: 'head' | 'cape' | 'hand' | 'foot'): number {
  return Math.round(asFiniteNumber(role.partFrames?.[part], 0));
}

function getPartScale(role: RoleDocument, part: 'head' | 'cape' | 'hand' | 'foot'): number {
  return asFiniteNumber(role.partScales?.[part], 1);
}

function exportDeco(layer: DecorationLayer): LegacyCompactDecoEntry | null {
  if (layer.visible === false) return null;
  return {
    c: layer.code,
    x: asFiniteNumber(layer.x, 0),
    y: asFiniteNumber(layer.y, 0),
    sx: asFiniteNumber(layer.scaleX, 1),
    sy: asFiniteNumber(layer.scaleY, 1),
    r: degreesToRadians(layer.rotation)
  };
}

function exportHead(layer: HeadLayerTransform): LegacyCompactDecoEntry | null {
  if (layer.visible === false) return null;
  return {
    c: 'head',
    x: asFiniteNumber(layer.x, 0),
    y: asFiniteNumber(layer.y, 0),
    sx: asFiniteNumber(layer.scaleX, 1),
    sy: asFiniteNumber(layer.scaleY, 1),
    r: degreesToRadians(layer.rotation)
  };
}

function exportLegacyDecos(role: RoleDocument): {
  entries: LegacyCompactDecoEntry[];
  projectedLayerIds?: string[];
  exportedDecoIds: string[];
} {
  const entries: LegacyCompactDecoEntry[] = [];
  const exportedDecoIds: string[] = [];
  const head = exportHead(role.headLayer);
  // The legacy importer inserts a virtual HEAD at the bottom if absent.
  const layerIds = role.groups?.length ? (head ? [] : [HEAD_LAYER_ID]) : undefined;
  const decosById = new Map<string, DecorationLayer[]>();
  for (let index = 0; index < role.decorations.length; index += 1) {
    const deco = role.decorations[index];
    const bucket = decosById.get(deco.id);
    if (bucket) bucket.push(deco);
    else decosById.set(deco.id, [deco]);
  }
  const topFirstOrder = layerIdsForRole(role);
  for (let index = topFirstOrder.length - 1; index >= 0; index -= 1) {
    const id = topFirstOrder[index];
    if (id === HEAD_LAYER_ID) {
      if (head) {
        entries.push(head);
        layerIds?.push(HEAD_LAYER_ID);
      }
      continue;
    }
    const deco = decosById.get(id)?.pop();
    if (!deco) continue;
    const entry = exportDeco(deco);
    if (entry) {
      entries.push(entry);
      exportedDecoIds.push(id);
      layerIds?.push(id);
    }
  }
  return {
    entries,
    projectedLayerIds: entries.length !== topFirstOrder.length ? layerIds : undefined,
    exportedDecoIds
  };
}

function buildLegacyEditorView(
  exportedDecoGroups: readonly LegacyDecoGroup[],
  exportedDecoIds: readonly string[],
  layerViewState?: LayerViewState
): LegacyEditorView | undefined {
  if (!layerViewState) return undefined;
  const hasAny =
    layerViewState.soloLayerIds.size > 0 ||
    layerViewState.soloGroupIds.size > 0 ||
    layerViewState.lockedLayerIds.size > 0 ||
    layerViewState.lockedGroupIds.size > 0;
  if (!hasAny) return undefined;

  const indexByDecoId = new Map<string, number>();
  for (let i = 0; i < exportedDecoIds.length; i += 1) {
    indexByDecoId.set(exportedDecoIds[i], i);
  }
  const validGroupIds = new Set(exportedDecoGroups.map((group) => group.id));

  const mapLayerIds = (ids: ReadonlySet<string>): { indices: number[]; head: boolean } => {
    const indices: number[] = [];
    let head = false;
    for (const id of ids) {
      if (id === HEAD_LAYER_ID) {
        head = true;
        continue;
      }
      const idx = indexByDecoId.get(id);
      if (idx !== undefined) indices.push(idx);
    }
    indices.sort((a, b) => a - b);
    return { indices, head };
  };

  const mapGroupIds = (ids: ReadonlySet<string>): string[] => {
    const result: string[] = [];
    for (const id of ids) {
      if (validGroupIds.has(id)) result.push(id);
    }
    return result;
  };

  const soloLayers = mapLayerIds(layerViewState.soloLayerIds);
  const lockedLayers = mapLayerIds(layerViewState.lockedLayerIds);
  const soloGroupIds = mapGroupIds(layerViewState.soloGroupIds);
  const lockedGroupIds = mapGroupIds(layerViewState.lockedGroupIds);

  const view: LegacyEditorView = {};
  if (soloLayers.indices.length) view.soloItemIndices = soloLayers.indices;
  if (soloLayers.head) view.soloHead = true;
  if (soloGroupIds.length) view.soloGroupIds = soloGroupIds;
  if (lockedLayers.indices.length) view.lockedItemIndices = lockedLayers.indices;
  if (lockedLayers.head) view.lockedHead = true;
  if (lockedGroupIds.length) view.lockedGroupIds = lockedGroupIds;

  return Object.keys(view).length > 0 ? view : undefined;
}

export function buildLegacyCompactPayload(
  role: RoleDocument,
  collapsedGroupIds?: ReadonlySet<string>,
  layerViewState?: LayerViewState
): LegacyTwrolePayload {
  const { entries, projectedLayerIds, exportedDecoIds } = exportLegacyDecos(role);
  const decoGroups = exportLegacyDecoGroups(role, collapsedGroupIds, projectedLayerIds);
  const editorView = buildLegacyEditorView(decoGroups, exportedDecoIds, layerViewState);
  return {
    data: {
      dr: getLegacyDr(role),
      cr: {
        head: { f: getPartFrame(role, 'head'), s: getPartScale(role, 'head') },
        cape: { f: getPartFrame(role, 'cape'), s: getPartScale(role, 'cape') },
        hand: { f: getPartFrame(role, 'hand'), s: getPartScale(role, 'hand') },
        foot: { f: getPartFrame(role, 'foot'), s: getPartScale(role, 'foot') },
        deco: entries
      }
    },
    hash: '',
    thumb: null,
    decoGroups,
    ...(editorView ? { editorView } : {})
  };
}

function cropRenderedDataUrl(rendered: RoleThumbnailCapture): string | null {
  const bounds = rendered.nonTransparentBounds;
  if (!bounds || !rendered.imageData || typeof document === 'undefined') return null;

  const width = Math.max(1, bounds.maxX - bounds.minX + 1);
  const height = Math.max(1, bounds.maxY - bounds.minY + 1);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext('2d');
    if (!context) return null;

    const output = context.createImageData(width, height);
    const source = rendered.imageData.data;
    const target = output.data;
    for (let y = 0; y < height; y += 1) {
      const sourceOffset = ((bounds.minY + y) * rendered.width + bounds.minX) * 4;
      const targetOffset = y * width * 4;
      target.set(source.subarray(sourceOffset, sourceOffset + width * 4), targetOffset);
    }
    context.putImageData(output, 0, 0);
    return canvas.toDataURL('image/png');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function thumbFromRenderedRole(rendered: RoleThumbnailCapture): LegacyTwroleThumb {
  const bounds = rendered.nonTransparentBounds;
  if (!bounds) {
    return {
      dataUrl: rendered.encodeSourcePng(),
      pivot: { x: 0, y: 0 }
    };
  }

  return {
    dataUrl: cropRenderedDataUrl(rendered) ?? rendered.encodeSourcePng(),
    pivot: {
      x: rendered.width / 2 - bounds.minX,
      y: rendered.height / 2 - bounds.minY
    }
  };
}

export async function renderLegacyExportThumb(role: RoleDocument): Promise<LegacyTwroleThumb> {
  const { captureRoleThumbnail } = await import('../stage/fullRoleRenderer');
  return captureRoleThumbnail(role, thumbFromRenderedRole);
}

export async function buildLegacyCompactPayloadWithThumb(
  role: RoleDocument,
  collapsedGroupIds?: ReadonlySet<string>,
  layerViewState?: LayerViewState
): Promise<LegacyTwrolePayload> {
  const payload = buildLegacyCompactPayload(role, collapsedGroupIds, layerViewState);
  const thumb = await renderLegacyExportThumb(role);
  return {
    ...payload,
    hash: md5Hex(thumb.dataUrl),
    thumb
  };
}

export async function createRoleJsonBlobWithThumb(
  role: RoleDocument,
  collapsedGroupIds?: ReadonlySet<string>,
  layerViewState?: LayerViewState
): Promise<Blob> {
  return new Blob(
    [JSON.stringify(await buildLegacyCompactPayloadWithThumb(role, collapsedGroupIds, layerViewState), null, 2)],
    { type: 'application/json' }
  );
}

export async function createTwroleBlobWithThumb(
  role: RoleDocument,
  collapsedGroupIds?: ReadonlySet<string>,
  layerViewState?: LayerViewState
): Promise<Blob> {
  const json = JSON.stringify(await buildLegacyCompactPayloadWithThumb(role, collapsedGroupIds, layerViewState));
  const compressed = gzip(json, { level: 1 });
  const header = new Uint8Array(TWROLE_HEADER);
  return new Blob([header, compressed], { type: 'application/octet-stream' });
}
