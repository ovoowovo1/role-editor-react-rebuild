import * as Y from 'yjs';
import type { HeadLayerTransform, RoleDocument } from '../../../types/role';
import type { RoleHistoryPatch } from '../../editor/editorHistoryTypes';
import { isDirectYjsPatch } from '../../editor/editorRoleHistoryPatch';
import {
  BODY_PARTS,
  ensureHeadLayerMap,
  isYDocInitialized
} from './roots';
import { beginYDocWriteContext, replaceYDocFromRole } from './writeContext';

/**
 * Direct O(k) Yjs writer for field/visibility/scalar RoleHistoryPatch updates.
 * Returns null when the patch requires the structural diff writer.
 */
export function tryApplyDirectRolePatchToYDoc(
  doc: Y.Doc,
  before: RoleDocument,
  after: RoleDocument,
  patch: RoleHistoryPatch,
  origin: unknown
): boolean | null {
  if (!isYDocInitialized(doc)) {
    replaceYDocFromRole(doc, after, origin);
    return true;
  }
  if (!isDirectYjsPatch(patch)) {
    return null;
  }

  const ctx = beginYDocWriteContext(doc, before, after, origin);
  if (!ctx.ready) return ctx.mutated;
  const { meta, decoMap, groupMap, staleLayer, staleGroup, write, writePositionRange } = ctx;

  doc.transact(() => {
    if (patch.name) write(meta, 'name', patch.name.after);
    if (patch.camp) write(meta, 'camp', patch.camp.after);
    if (patch.gender) write(meta, 'gender', patch.gender.after);
    if (patch.positionRange) writePositionRange(patch.positionRange.after);

    if (patch.parts) {
      for (const part of BODY_PARTS) {
        if (patch.parts.before[part] !== patch.parts.after[part]) {
          write(meta, `part.${part}`, patch.parts.after[part]);
        }
      }
    }
    if (patch.partFrames) {
      for (const part of BODY_PARTS) {
        if (patch.partFrames.before[part] !== patch.partFrames.after[part]) {
          write(meta, `partFrame.${part}`, patch.partFrames.after[part]);
        }
      }
    }
    if (patch.partScales) {
      for (const part of BODY_PARTS) {
        if (patch.partScales.before[part] !== patch.partScales.after[part]) {
          write(meta, `partScale.${part}`, patch.partScales.after[part]);
        }
      }
    }

    const headKeys = Object.keys(patch.headLayer) as (keyof HeadLayerTransform)[];
    if (headKeys.length > 0) {
      const headMap = ensureHeadLayerMap(meta);
      for (const key of headKeys) {
        const change = patch.headLayer[key];
        if (change) write(headMap, key, change.after);
      }
    }

    for (const change of patch.decorations.fields) {
      const id = patch.idPool.ids[change.index];
      const entry = decoMap.get(id);
      if (!(entry instanceof Y.Map) || staleLayer(id)) continue;
      for (const key of Object.keys(change.after) as (keyof typeof change.after)[]) {
        write(entry, key, change.after[key]);
      }
    }

    const visibility = patch.decorations.visibility;
    if (visibility) {
      for (let i = 0; i < visibility.indices.length; i += 1) {
        const id = patch.idPool.ids[visibility.indices[i]];
        const entry = decoMap.get(id);
        if (!(entry instanceof Y.Map) || staleLayer(id)) continue;
        write(entry, 'visible', visibility.after[i] === 1);
      }
    }

    for (const change of patch.groups.fields) {
      const id = patch.idPool.ids[change.index];
      const entry = groupMap.get(id);
      if (!(entry instanceof Y.Map) || staleGroup(id)) continue;
      if (change.after.name !== undefined) write(entry, 'name', change.after.name);
      if (change.after.visible !== undefined) write(entry, 'visible', change.after.visible);
    }

    ctx.commitUpdatedAt();
  }, origin);

  return ctx.isMutated();
}
