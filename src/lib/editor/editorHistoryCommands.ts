import type { RoleDocument } from '../../types/role';
import { applyRoleHistoryPatch } from './editorRoleHistoryPatch';
import type { RoleHistoryEntry } from './editorHistoryTypes';

export interface RoleHistoryStepResult {
  nextRole: RoleDocument;
  inverseEntry: RoleHistoryEntry;
  restoreSelectionIds: string[] | undefined;
}

function invertPatchEntry(entry: RoleHistoryEntry): RoleHistoryEntry {
  if (entry.selectionIds === undefined && entry.inverseSelectionIds === undefined) {
    return { kind: 'patch', patch: entry.patch };
  }
  return {
    kind: 'patch',
    patch: entry.patch,
    selectionIds: entry.inverseSelectionIds ?? entry.selectionIds,
    inverseSelectionIds: entry.selectionIds
  };
}

export function resolveRoleHistoryUndo(
  currentRole: RoleDocument,
  entry: RoleHistoryEntry
): RoleHistoryStepResult {
  return {
    nextRole: applyRoleHistoryPatch(currentRole, entry.patch, 'before'),
    inverseEntry: invertPatchEntry(entry),
    restoreSelectionIds: entry.selectionIds
  };
}

export function resolveRoleHistoryRedo(
  currentRole: RoleDocument,
  entry: RoleHistoryEntry
): RoleHistoryStepResult {
  return {
    nextRole: applyRoleHistoryPatch(currentRole, entry.patch, 'after'),
    inverseEntry: invertPatchEntry(entry),
    restoreSelectionIds: entry.selectionIds
  };
}
