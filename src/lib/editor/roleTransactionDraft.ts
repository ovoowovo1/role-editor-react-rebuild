import { HEAD_LAYER_ID } from '../../constants/layers';
import type {
  DecorationGroup,
  DecorationLayer,
  HeadLayerTransform,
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

const DECORATION_NON_VISIBLE_KEYS = [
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

const HEAD_LAYER_KEYS = [
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotation',
  'visible',
  'opacity'
] as const satisfies readonly (keyof HeadLayerTransform)[];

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
  patchHeadLayer(fields: Partial<HeadLayerTransform>): boolean;
  patchBaseAppearance(update: BaseRoleAppearanceUpdate): boolean;
  patchGroupFields(groupId: string, fields: Partial<Pick<DecorationGroup, 'name' | 'visible'>>): boolean;
  replaceWithDiff(nextRole: RoleDocument): boolean;
  finalize(): RoleDraftCommit | null;
}

function sameParts(a: RoleDocument['parts'], b: RoleDocument['parts']): boolean {
  return a.head === b.head && a.hand === b.hand && a.foot === b.foot && a.cape === b.cape;
}

function samePartNumbers(
  a: RoleDocument['partFrames'] | RoleDocument['partScales'],
  b: RoleDocument['partFrames'] | RoleDocument['partScales']
): boolean {
  return a.head === b.head && a.hand === b.hand && a.foot === b.foot && a.cape === b.cape;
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

    patchHeadLayer(fields) {
      let changed = false;
      for (const key of Object.keys(fields) as (keyof HeadLayerTransform)[]) {
        if (current.headLayer[key] !== fields[key]) {
          changed = true;
          break;
        }
      }
      if (!changed) return false;
      current = touch({
        ...current,
        headLayer: { ...current.headLayer, ...fields }
      });
      touchedHead = true;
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

    replaceWithDiff(nextRole) {
      if (nextRole === current) return false;
      current = nextRole;
      usedDiffFallback = true;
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

      if (touchedMeta) {
        if (base.schemaVersion !== current.schemaVersion) {
          patch.schemaVersion = { before: base.schemaVersion, after: current.schemaVersion };
          hasChanges = true;
        }
        if (base.name !== current.name) {
          patch.name = { before: base.name, after: current.name };
          hasChanges = true;
        }
        if (base.camp !== current.camp) {
          patch.camp = { before: base.camp, after: current.camp };
          hasChanges = true;
        }
        if (base.gender !== current.gender) {
          patch.gender = { before: base.gender, after: current.gender };
          hasChanges = true;
        }
        if (base.positionRange !== current.positionRange) {
          patch.positionRange = { before: base.positionRange, after: current.positionRange };
          hasChanges = true;
        }
        if (!sameParts(base.parts, current.parts)) {
          patch.parts = { before: { ...base.parts }, after: { ...current.parts } };
          hasChanges = true;
        }
        if (!samePartNumbers(base.partFrames, current.partFrames)) {
          patch.partFrames = { before: { ...base.partFrames }, after: { ...current.partFrames } };
          hasChanges = true;
        }
        if (!samePartNumbers(base.partScales, current.partScales)) {
          patch.partScales = { before: { ...base.partScales }, after: { ...current.partScales } };
          hasChanges = true;
        }
      }

      if (touchedHead) {
        for (const key of HEAD_LAYER_KEYS) {
          if (base.headLayer[key] !== current.headLayer[key]) {
            patch.headLayer[key] = {
              before: base.headLayer[key],
              after: current.headLayer[key]
            } as never;
            hasChanges = true;
          }
        }
      }

      if (touchedDecorationIds.size > 0) {
        const currentIndex = layerIndex(current.decorations);
        const visibilityIndices: number[] = [];
        const visibilityBefore: number[] = [];
        const visibilityAfter: number[] = [];

        for (const id of touchedDecorationIds) {
          const beforePos = baseIndex.get(id);
          const afterPos = currentIndex.get(id);
          if (beforePos === undefined || afterPos === undefined) continue;
          const beforeLayer = base.decorations[beforePos];
          const afterLayer = current.decorations[afterPos];
          if (beforeLayer === afterLayer) continue;

          if (beforeLayer.visible !== afterLayer.visible) {
            visibilityIndices.push(internHistoryId(idPool, id));
            visibilityBefore.push(beforeLayer.visible ? 1 : 0);
            visibilityAfter.push(afterLayer.visible ? 1 : 0);
            hasChanges = true;
          }

          let beforeFields: Partial<Omit<DecorationLayer, 'id' | 'visible'>> | undefined;
          let afterFields: Partial<Omit<DecorationLayer, 'id' | 'visible'>> | undefined;
          for (const key of DECORATION_NON_VISIBLE_KEYS) {
            if (beforeLayer[key] !== afterLayer[key]) {
              beforeFields ??= {};
              afterFields ??= {};
              (beforeFields as Record<string, unknown>)[key] = beforeLayer[key];
              (afterFields as Record<string, unknown>)[key] = afterLayer[key];
            }
          }
          if (beforeFields && afterFields) {
            patch.decorations.fields.push({
              index: internHistoryId(idPool, id),
              before: beforeFields,
              after: afterFields
            });
            hasChanges = true;
          }
        }

        if (visibilityIndices.length > 0) {
          patch.decorations.visibility = {
            indices: Uint32Array.from(visibilityIndices),
            before: Uint8Array.from(visibilityBefore),
            after: Uint8Array.from(visibilityAfter)
          };
        }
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
          if (beforeGroup.name !== afterGroup.name) {
            beforeFields.name = beforeGroup.name;
            afterFields.name = afterGroup.name;
            groupChanged = true;
          }
          if (beforeGroup.visible !== afterGroup.visible) {
            beforeFields.visible = beforeGroup.visible;
            afterFields.visible = afterGroup.visible;
            groupChanged = true;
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
