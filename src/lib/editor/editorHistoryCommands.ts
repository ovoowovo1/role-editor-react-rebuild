import type { RoleDocument } from '../../types/role';
import {
  applyDecorationTransformTarget,
  applyTranslateDelta,
  captureDecorationTransforms
} from './editorTransformUtils';
import { applyRoleHistoryPatch } from './editorRoleHistoryPatch';
import type { RoleHistoryEntry } from './editorHistoryTypes';

export interface RoleHistoryStepResult {
  nextRole: RoleDocument;
  inverseEntry: RoleHistoryEntry;
  restoreSelectionIds: string[] | undefined;
}

export function resolveRoleHistoryUndo(
  currentRole: RoleDocument,
  entry: RoleHistoryEntry
): RoleHistoryStepResult {
  if (entry.kind === 'translate') {
    return {
      nextRole: applyTranslateDelta(currentRole, entry.ids, -entry.dx, -entry.dy),
      inverseEntry: entry,
      restoreSelectionIds: entry.selectionIds
    };
  }

  if (entry.kind === 'transform') {
    const currentTarget = captureDecorationTransforms(currentRole, entry.selectionIds);
    return {
      nextRole: applyDecorationTransformTarget(currentRole, entry.target),
      inverseEntry: {
        kind: 'transform',
        target: currentTarget.length ? currentTarget : entry.target,
        selectionIds: entry.selectionIds
      },
      restoreSelectionIds: entry.selectionIds
    };
  }

  const inverseEntry: RoleHistoryEntry =
    entry.selectionIds === undefined && entry.inverseSelectionIds === undefined
      ? { kind: 'patch', patch: entry.patch }
      : {
          kind: 'patch',
          patch: entry.patch,
          selectionIds: entry.inverseSelectionIds ?? entry.selectionIds,
          inverseSelectionIds: entry.selectionIds
        };

  return {
    nextRole: applyRoleHistoryPatch(currentRole, entry.patch, 'before'),
    inverseEntry,
    restoreSelectionIds: entry.selectionIds
  };
}

export function resolveRoleHistoryRedo(
  currentRole: RoleDocument,
  entry: RoleHistoryEntry
): RoleHistoryStepResult {
  if (entry.kind === 'translate') {
    return {
      nextRole: applyTranslateDelta(currentRole, entry.ids, entry.dx, entry.dy),
      inverseEntry: entry,
      restoreSelectionIds: entry.selectionIds
    };
  }

  if (entry.kind === 'transform') {
    const currentTarget = captureDecorationTransforms(currentRole, entry.selectionIds);
    return {
      nextRole: applyDecorationTransformTarget(currentRole, entry.target),
      inverseEntry: {
        kind: 'transform',
        target: currentTarget.length ? currentTarget : entry.target,
        selectionIds: entry.selectionIds
      },
      restoreSelectionIds: entry.selectionIds
    };
  }

  const inverseEntry: RoleHistoryEntry =
    entry.selectionIds === undefined && entry.inverseSelectionIds === undefined
      ? { kind: 'patch', patch: entry.patch }
      : {
          kind: 'patch',
          patch: entry.patch,
          selectionIds: entry.inverseSelectionIds ?? entry.selectionIds,
          inverseSelectionIds: entry.selectionIds
        };

  return {
    nextRole: applyRoleHistoryPatch(currentRole, entry.patch, 'after'),
    inverseEntry,
    restoreSelectionIds: entry.selectionIds
  };
}
