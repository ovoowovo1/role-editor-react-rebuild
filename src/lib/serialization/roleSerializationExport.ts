import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import { layerIdsForRole } from '../editor/layerOrdering';
import { createTwroleBlobWithThumb } from './legacyTwroleExport';
import { normalizeRoleDocument } from './roleSchemaV1';
import {
  rotationRadiansForExport,
  type LegacyCompactDecoEntry,
  type LegacyCompactRoleConfig
} from './roleSerializationLegacy';

export const createTwroleBlob = createTwroleBlobWithThumb;

function exportOldEditorDecolist(role: RoleDocument): LegacyCompactDecoEntry[] {
  const normalized = normalizeRoleDocument(role);
  const decosById = new Map<string, DecorationLayer[]>();
  for (const deco of normalized.decorations) {
    const bucket = decosById.get(deco.id);
    if (bucket) bucket.push(deco);
    else decosById.set(deco.id, [deco]);
  }
  const entries: LegacyCompactDecoEntry[] = [];
  const topFirstOrder = layerIdsForRole(normalized);
  for (let index = topFirstOrder.length - 1; index >= 0; index -= 1) {
    const id = topFirstOrder[index];
    if (id === HEAD_LAYER_ID) {
      entries.push({
        c: 'head',
        x: normalized.headLayer.x,
        y: normalized.headLayer.y,
        sx: normalized.headLayer.scaleX,
        sy: normalized.headLayer.scaleY,
        r: (normalized.headLayer.rotation * Math.PI) / 180
      });
      continue;
    }
    const layer = decosById.get(id)?.pop();
    if (!layer) continue;
    entries.push({
      c: layer.code,
      x: layer.x,
      y: layer.y,
      sx: layer.scaleX,
      sy: layer.scaleY,
      r: rotationRadiansForExport(layer)
    });
  }
  return entries;
}

export function exportOriginalLikeRoleConfig(role: RoleDocument): LegacyCompactRoleConfig {
  const normalized = normalizeRoleDocument(role);
  const deco = exportOldEditorDecolist(normalized);

  return {
    head: { f: normalized.partFrames.head, s: normalized.headLayer.scaleX },
    cape: { f: normalized.partFrames.cape, s: normalized.partScales.cape },
    hand: { f: normalized.partFrames.hand, s: normalized.partScales.hand },
    foot: { f: normalized.partFrames.foot, s: normalized.partScales.foot },
    deco
  };
}
