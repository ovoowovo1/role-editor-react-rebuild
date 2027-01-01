import { HEAD_LAYER_ID } from '../../constants/layers';
import type {
  DecorationGroup,
  DecorationLayer,
  RoleDocument
} from '../../types/role';
import {
  applyPartialDecorationPatch,
  decorationTransformsBetween,
  editDecorations,
  layerIndex
} from './decorationEdits';
import {
  roleWithSelectedVisibility,
  roleWithToggledDecorationVisibility
} from './editorDecorationMutations';
import type {
  DecorationTransformTarget,
  HistoryIdPool,
  RoleHistoryPatch
} from './editorHistoryTypes';
import { applyBaseRoleAppearanceUpdate, type BaseRoleAppearanceUpdate } from './editorRoleCommands';
import {
  createDecorationDiffCollector,
  createEmptyRoleHistoryPatch,
  createHistoryIdPool,
  createRoleHistoryPatch,
  internHistoryId,
  isDirectYjsPatch
} from './editorRoleHistoryPatch';
import { touch } from './editorRoleUtils';
import { patchDecorationForSelectionDrag as applySelectionDragPatch } from './editorSelectionCommands';
import { applyDecorationTransformTarget, applyTranslateDelta } from './editorTransformUtils';
import { applyTransformUpdate } from './editorTransformUpdates';
import {
  diffHeadLayerIntoPatch,
  diffRoleMetaIntoPatch,
  setGroupPatchField,
  type GroupFieldKey
} from './roleFieldKeys';

const DRAFT_GROUP_FIELD_KEYS: readonly GroupFieldKey[] = ['name', 'visible'];

export interface RoleDraftCommit {
  before: RoleDocument;
  after: RoleDocument;
  patch: RoleHistoryPatch;
  directYjsEligible: boolean;
}

export interface ActiveRoleTransaction {
  draft: RoleTransactionDraft;
  selectionBefore: string[];
  preview: boolean;
  synchronous?: boolean;
  startedInCollab?: boolean;
  transformTargetsBefore: DecorationTransformTarget[] | null;
}

export interface RoleTransactionDraft {
  readonly base: RoleDocument;
  readonly current: RoleDocument;
  patchDecorationFields(id: string, fields: Partial<Omit<DecorationLayer, 'id'>>): boolean;
  patchDecorationForSelectionDrag(
    id: string,
    fields: Partial<DecorationLayer>,
    selectedIds: string[]
  ): boolean;
  translateDecorations(ids: readonly string[], dx: number, dy: number): boolean;
  setDecorationsTransform(targets: readonly DecorationTransformTarget[]): boolean;
  applyTransformUpdater(
    updater: (current: RoleDocument) => RoleDocument,
    touchedIds: readonly string[]
  ): boolean;
  setDecorationsVisibility(ids: readonly string[], visible: boolean): boolean;
  toggleDecorationVisibility(id: string): boolean;
  patchBaseAppearance(update: BaseRoleAppearanceUpdate): boolean;
  patchGroupFields(groupId: string, fields: Partial<Pick<DecorationGroup, 'name' | 'visible'>>): boolean;
  finalize(): RoleDraftCommit | null;
}

export function createRoleTransactionDraft(
  base: RoleDocument,
  idPool: HistoryIdPool = createHistoryIdPool()
): RoleTransactionDraft {
  let current = base;
  const touchedDecorationIds = new Set<string>();
  const touchedGroupIds = new Set<string>();
  let touchedMeta = false;
  let touchedHead = false;
  const baseIndex = layerIndex(base.decorations);
  let usedDiffFallback = baseIndex.size !== base.decorations.length;

  function markDecorations(ids: Iterable<string>) {
    for (const id of ids) {
      if (id && id !== HEAD_LAYER_ID) touchedDecorationIds.add(id);
    }
  }

  return {
    get base() {
      return base;
    },
    get current() {
      return current;
    },

    patchDecorationFields(id, fields) {
      const next = editDecorations(current, [id], (layer) => applyPartialDecorationPatch(layer, fields));
      if (next === current) return false;
      current = next;
      markDecorations([id]);
      return true;
    },

    patchDecorationForSelectionDrag(id, fields, selectedIds) {
      const next = applySelectionDragPatch(current, id, fields, selectedIds);
      if (next === current) return false;
      current = next;
      markDecorations([id]);
      markDecorations(selectedIds);
      return true;
    },

    translateDecorations(ids, dx, dy) {
      if (!ids.length || (Math.abs(dx) <= Number.EPSILON && Math.abs(dy) <= Number.EPSILON)) {
        return false;
      }
      const next = applyTranslateDelta(current, [...ids], dx, dy);
      if (next === current) return false;
      current = next;
      markDecorations(ids);
      return true;
    },

    setDecorationsTransform(targets) {
      if (!targets.length) return false;
      const next = applyDecorationTransformTarget(current, [...targets]);
      if (next === current) return false;
      current = next;
      for (const target of targets) {
        if (target.id !== HEAD_LAYER_ID) touchedDecorationIds.add(target.id);
      }
      return true;
    },

    applyTransformUpdater(updater, touchedIds) {
      const previous = current;
      const next = applyTransformUpdate(previous, updater);
      if (next === previous) return false;
      current = next;
      if (next.headLayer !== previous.headLayer) {
        touchedHead = true;
      }
      if (next.decorations.length !== base.decorations.length) {
        usedDiffFallback = true;
      } else if (next.decorations !== previous.decorations) {
        const changedIndices = decorationTransformsBetween(previous.decorations, next.decorations);
        if (changedIndices) {
          for (const index of changedIndices) {
            const item = next.decorations[index];
            if (item?.id && item.id !== HEAD_LAYER_ID) touchedDecorationIds.add(item.id);
          }
        } else if (touchedIds.length > 0) {
          markDecorations(touchedIds);
        } else {
          usedDiffFallback = true;
        }
      } else {
        markDecorations(touchedIds);
      }
      return true;
    },

    setDecorationsVisibility(ids, visible) {
      if (!ids.length) return false;
      if (usedDiffFallback) {
        const next = roleWithSelectedVisibility(current, ids, visible);
        if (next === current) return false;
        current = next;
        return true;
      }
      const next = editDecorations(current, ids, (layer) =>
        layer.visible === visible ? layer : { ...layer, visible }
      );
      if (next === current) return false;
      current = next;
      markDecorations(ids);
      return true;
    },

    toggleDecorationVisibility(id) {
      if (id === HEAD_LAYER_ID) {
        current = touch({
          ...current,
          headLayer: { ...current.headLayer, visible: current.headLayer.visible === false }
        });
        touchedHead = true;
        return true;
      }
      if (usedDiffFallback) {
        const next = roleWithToggledDecorationVisibility(current, id);
        if (next === current) return false;
        current = next;
        return true;
      }
      const next = editDecorations(current, [id], (layer) => ({
        ...layer,
        visible: !layer.visible
      }));
      if (next === current) return false;
      current = next;
      markDecorations([id]);
      return true;
    },

    patchBaseAppearance(update) {
      const next = applyBaseRoleAppearanceUpdate(current, update);
      if (next === current) return false;
      current = next;
      touchedMeta = true;
      const bothEmptyGroups = (base.groups?.length ?? 0) === 0 && (next.groups?.length ?? 0) === 0;
      if ((next.groups !== base.groups && !bothEmptyGroups) || next.layerOrder !== base.layerOrder) {
        usedDiffFallback = true;
      }
      return true;
    },

    patchGroupFields(groupId, fields) {
      const groups = current.groups ?? [];
      const index = groups.findIndex((group) => group.id === groupId);
      if (index === -1) return false;
      const existing = groups[index];
      const nextName = fields.name !== undefined ? fields.name.trim() || existing.name : existing.name;
      const nextVisible = fields.visible !== undefined ? fields.visible : existing.visible;
      if (nextName === existing.name && nextVisible === existing.visible) return false;
      const nextGroups = groups.slice();
      nextGroups[index] = { ...existing, name: nextName, visible: nextVisible };
      current = touch({ ...current, groups: nextGroups });
      touchedGroupIds.add(groupId);
      return true;
    },

    finalize() {
      if (current === base) return null;
      if (usedDiffFallback) {
        const patch = createRoleHistoryPatch(base, current, idPool);
        if (!patch) return null;
        return {
          before: base,
          after: current,
          patch,
          directYjsEligible: isDirectYjsPatch(patch)
        };
      }

      const patch = createEmptyRoleHistoryPatch(idPool);
      let hasChanges = false;

      if (touchedMeta && diffRoleMetaIntoPatch(base, current, patch)) {
        hasChanges = true;
      }

      if (touchedHead && diffHeadLayerIntoPatch(base.headLayer, current.headLayer, patch)) {
        hasChanges = true;
      }

      if (touchedDecorationIds.size > 0) {
        const currentIndex = layerIndex(current.decorations);
        const decoDiffs = createDecorationDiffCollector(idPool, patch);

        for (const id of touchedDecorationIds) {
          const beforePos = baseIndex.get(id);
          const afterPos = currentIndex.get(id);
          if (beforePos === undefined || afterPos === undefined) continue;
          const beforeLayer = base.decorations[beforePos];
          const afterLayer = current.decorations[afterPos];
          if (beforeLayer === afterLayer) continue;

          if (decoDiffs.recordPair(beforeLayer, afterLayer)) {
            hasChanges = true;
          }
        }

        decoDiffs.flushVisibility();
      }

      if (touchedGroupIds.size > 0) {
        const baseGroups = base.groups ?? [];
        const currentGroups = current.groups ?? [];
        const baseGroupMap = new Map(baseGroups.map((group) => [group.id, group]));
        const currentGroupMap = new Map(currentGroups.map((group) => [group.id, group]));

        for (const groupId of touchedGroupIds) {
          const beforeGroup = baseGroupMap.get(groupId);
          const afterGroup = currentGroupMap.get(groupId);
          if (!beforeGroup || !afterGroup || beforeGroup === afterGroup) continue;
          const beforeFields: Partial<Omit<DecorationGroup, 'id'>> = {};
          const afterFields: Partial<Omit<DecorationGroup, 'id'>> = {};
          let groupChanged = false;
          for (const key of DRAFT_GROUP_FIELD_KEYS) {
            if (beforeGroup[key] !== afterGroup[key]) {
              setGroupPatchField(beforeFields, beforeGroup, key);
              setGroupPatchField(afterFields, afterGroup, key);
              groupChanged = true;
            }
          }
          if (groupChanged) {
            patch.groups.fields.push({
              index: internHistoryId(idPool, groupId),
              before: beforeFields,
              after: afterFields
            });
            hasChanges = true;
          }
        }
      }

      if (!hasChanges) return null;
      if (base.updatedAt !== current.updatedAt) {
        patch.updatedAt = { before: base.updatedAt, after: current.updatedAt };
      }

      return {
        before: base,
        after: current,
        patch,
        directYjsEligible: true
      };
    }
  };
}
