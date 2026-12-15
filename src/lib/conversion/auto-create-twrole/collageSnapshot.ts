import type { DecorationLayer } from '../../../types/role';
import {
  AUTO_CREATE_SNAPSHOT_VERSION,
  autoCreateSnapshotSettingsSignature,
  type AutoCreateTwroleLegacyDecoEntry,
  type AutoCreateTwroleSettings,
  type AutoCreateTwroleSnapshot
} from './contracts';
import type {
  BBox,
  SourceTile,
  TargetImageData,
  TileRecord,
  TransformedImage
} from './internalTypes';
import { sourceSignatureForTiles } from './sourcePipeline';
import { variantGeometry, type VariantCache } from './variantCache';
import { candidateFitsContainment } from './containment';
import { buildDecoDraft, canonicalCandidateTransform } from './candidateSearch';

export interface RestoreTileValidationOptions {
  cache?: VariantCache;
  placementMask?: Uint8Array;
}

export function validateAndBuildRestoredTiles(
  snapshot: AutoCreateTwroleSnapshot,
  sources: readonly SourceTile[],
  width: number,
  height: number,
  options?: RestoreTileValidationOptions
): TileRecord[] | null {
  const restored: TileRecord[] = [];
  const cache = options?.cache;
  const placementMask = options?.placementMask;

  for (const tile of snapshot.tiles) {
    if (
      !tile ||
      typeof tile !== 'object' ||
      !tile.active ||
      !Number.isInteger(tile.sourceId) ||
      !Number.isFinite(tile.sxInternal) ||
      !Number.isFinite(tile.syInternal) ||
      Math.abs(tile.sxInternal) < 1.0e-9 ||
      Math.abs(tile.syInternal) < 1.0e-9 ||
      !Number.isFinite(tile.rDeg) ||
      Math.abs(tile.rDeg) > 180 ||
      !Number.isFinite(tile.centerX) ||
      !Number.isFinite(tile.centerY) ||
      !Number.isFinite(tile.gainMse) ||
      !tile.decoration ||
      typeof tile.decoration !== 'object' ||
      !tile.legacy ||
      typeof tile.legacy !== 'object' ||
      !Array.isArray(tile.bbox) ||
      tile.bbox.length !== 4 ||
      tile.bbox.some((value) => !Number.isInteger(value))
    ) {
      return null;
    }

    const source = sources[tile.sourceId];
    if (!source || source.idx !== tile.sourceId) return null;

    const canonical = canonicalCandidateTransform(
      source,
      tile.sxInternal,
      tile.syInternal,
      tile.rDeg,
      width,
      height
    );
    if (
      Math.abs(canonical.sxInternal - tile.sxInternal) > 1.0e-12 ||
      Math.abs(canonical.syInternal - tile.syInternal) > 1.0e-12 ||
      canonical.rDeg !== tile.rDeg ||
      canonical.sxInternal === 0 ||
      canonical.syInternal === 0
    ) {
      return null;
    }

    const geometry = variantGeometry(source, tile.sxInternal, tile.syInternal, tile.rDeg);
    if (
      !Number.isFinite(geometry.width) ||
      !Number.isFinite(geometry.height) ||
      geometry.width > width * 1.5 ||
      geometry.height > height * 1.5
    ) {
      return null;
    }

    let rgba: TransformedImage | undefined;
    let extentW = geometry.width;
    let extentH = geometry.height;
    if (cache) {
      rgba = cache.get(source, tile.sxInternal, tile.syInternal, tile.rDeg);
      extentW = rgba.width;
      extentH = rgba.height;
    }

    const left = Math.round(tile.centerX - extentW / 2);
    const top = Math.round(tile.centerY - extentH / 2);
    const right = left + extentW;
    const bottom = top + extentH;
    if (tile.centerX !== left + extentW / 2 || tile.centerY !== top + extentH / 2) return null;
    const bbox: BBox = [left, top, right, bottom];
    if (bbox.some((value, index) => value !== tile.bbox[index])) return null;
    if (rgba && placementMask && !candidateFitsContainment(rgba, bbox, placementMask, width, height)) {
      return null;
    }

    const draft = buildDecoDraft(
      source,
      tile.centerX,
      tile.centerY,
      tile.sxInternal,
      tile.syInternal,
      tile.rDeg,
      width,
      height
    );
    const decorationMatches =
      typeof tile.decoration.id === 'string' &&
      tile.decoration.id.length > 0 &&
      tile.decoration.code === draft.code &&
      tile.decoration.assetId === draft.assetId &&
      tile.decoration.name === draft.name &&
      tile.decoration.x === draft.x &&
      tile.decoration.y === draft.y &&
      tile.decoration.scaleX === draft.scaleX &&
      tile.decoration.scaleY === draft.scaleY &&
      tile.decoration.rotation === draft.rotation &&
      tile.decoration.visible === true &&
      tile.decoration.opacity === 1;
    const legacyMatches =
      tile.legacy.c === draft.legacy.c &&
      tile.legacy.x === draft.legacy.x &&
      tile.legacy.y === draft.legacy.y &&
      tile.legacy.sx === draft.legacy.sx &&
      tile.legacy.sy === draft.legacy.sy &&
      tile.legacy.r === draft.legacy.r;
    if (!decorationMatches || !legacyMatches) return null;

    restored.push({
      active: true,
      sourceId: tile.sourceId,
      sxInternal: tile.sxInternal,
      syInternal: tile.syInternal,
      rDeg: tile.rDeg,
      bbox,
      centerX: tile.centerX,
      centerY: tile.centerY,
      decoration: { ...tile.decoration },
      legacy: { ...tile.legacy },
      gainMse: tile.gainMse
    });
  }

  return restored;
}

export function serializeActiveSnapshotTiles(tiles: readonly TileRecord[]): AutoCreateTwroleSnapshot['tiles'] {
  const out: AutoCreateTwroleSnapshot['tiles'] = [];
  for (const tile of tiles) {
    if (!tile.active) continue;
    out.push({
      active: true,
      sourceId: tile.sourceId,
      sxInternal: tile.sxInternal,
      syInternal: tile.syInternal,
      rDeg: tile.rDeg,
      centerX: tile.centerX,
      centerY: tile.centerY,
      bbox: [...tile.bbox],
      decoration: { ...tile.decoration },
      legacy: { ...tile.legacy },
      gainMse: tile.gainMse
    });
  }
  return out;
}

export function buildCollageSnapshot(params: {
  tiles: AutoCreateTwroleSnapshot['tiles'];
  sources: readonly SourceTile[];
  settings: AutoCreateTwroleSettings;
  rngState: number;
  rngSpareNormal: number | null;
  experienceState: AutoCreateTwroleSnapshot['experienceState'];
  step: number;
  totalSteps: number;
  finalPruneStep: number;
  seed: number;
  target: Pick<TargetImageData, 'width' | 'height' | 'sourceWidth' | 'sourceHeight'>;
  targetSignature: string;
  warnings: readonly string[];
  accepted: number;
  rejected: number;
  pruned: number;
  replaced: number;
  mse: number;
  signatures?: Pick<AutoCreateTwroleSnapshot, 'sourceSignature' | 'settingsSignature'>;
}): AutoCreateTwroleSnapshot {
  return {
    version: AUTO_CREATE_SNAPSHOT_VERSION,
    targetWidth: params.target.width,
    targetHeight: params.target.height,
    sourceWidth: params.target.sourceWidth,
    sourceHeight: params.target.sourceHeight,
    sourceCount: params.sources.length,
    sourceSignature: params.signatures?.sourceSignature ?? sourceSignatureForTiles(params.sources),
    targetSignature: params.targetSignature,
    settingsSignature: params.signatures?.settingsSignature ?? autoCreateSnapshotSettingsSignature(params.settings),
    experienceState: params.experienceState,
    step: Math.max(0, Math.round(params.step)),
    totalSteps: Math.max(1, Math.round(params.totalSteps)),
    finalPruneStep: Math.max(0, Math.round(params.finalPruneStep)),
    seed: params.seed,
    rngState: params.rngState,
    rngSpareNormal: params.rngSpareNormal,
    accepted: params.accepted,
    rejected: params.rejected,
    pruned: params.pruned,
    replaced: params.replaced,
    mse: params.mse,
    tiles: params.tiles,
    warnings: [...params.warnings]
  };
}

export function exportCollageDecorations(tiles: readonly TileRecord[]): DecorationLayer[] {
  // Python export_deco() is in render order: first accepted = bottom,
  // last accepted = top. role-editor-react-rebuild stores RoleDocument
  // decorations in top-first order and reverses them when drawing/exporting.
  const decorations: DecorationLayer[] = [];
  for (let index = tiles.length - 1; index >= 0; index--) {
    const tile = tiles[index];
    if (tile.active) decorations.push(tile.decoration);
  }
  return decorations;
}

export function exportCollageLegacyDeco(tiles: readonly TileRecord[]): AutoCreateTwroleLegacyDecoEntry[] {
  const legacy: AutoCreateTwroleLegacyDecoEntry[] = [];
  for (const tile of tiles) if (tile.active) legacy.push(tile.legacy);
  return legacy;
}

export function exportCollageResultTiles(
  tiles: readonly TileRecord[]
): { decorations: DecorationLayer[]; legacy: AutoCreateTwroleLegacyDecoEntry[] } {
  const decorations: DecorationLayer[] = [];
  const legacy: AutoCreateTwroleLegacyDecoEntry[] = [];
  for (const tile of tiles) {
    if (!tile.active) continue;
    decorations.push(tile.decoration);
    legacy.push(tile.legacy);
  }
  return { decorations: decorations.reverse(), legacy };
}
