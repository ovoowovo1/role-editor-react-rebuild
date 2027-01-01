import { useCallback, useMemo } from 'react';
import type { MutableRefObject } from 'react';
import type { DecorationLayer, RoleDocument } from '../types/role';
import { settingsForScope, type InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import {
  insertDecorationBatchIntoRole,
  mergeImportedDecorationsIntoRole,
  replaceDecorationGroupBatchIntoRole
} from '../lib/editor/editorImportMerge';

interface UseRoleMergeCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  collapsedGroupIdsRef: MutableRefObject<ReadonlySet<string>>;
  insertDraftSettings: InsertDraftSettings;
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
  addCollapsedGroupIds(ids?: readonly string[]): void;
}

export function useRoleMergeCommands({
  roleRef,
  collapsedGroupIdsRef,
  insertDraftSettings,
  commitRole,
  addCollapsedGroupIds
}: UseRoleMergeCommandsOptions) {
  const mergeImportedRole = useCallback(
    (incoming: RoleDocument, incomingCollapsedGroupIds?: readonly string[]) => {
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.mergeBatch);
      const result = mergeImportedDecorationsIntoRole(
        roleRef.current,
        incoming,
        settings,
        incomingCollapsedGroupIds ? new Set(incomingCollapsedGroupIds) : undefined
      );
      if (!result) return;
      addCollapsedGroupIds(result.collapsedGroupIds);
      commitRole(result.role, result.copiedIds);
    },
    [addCollapsedGroupIds, commitRole, insertDraftSettings, roleRef]
  );

  const insertDecorationBatch = useCallback(
    (decorations: DecorationLayer[], groupName: string) => {
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.mergeBatch);
      const result = insertDecorationBatchIntoRole(roleRef.current, decorations, groupName, settings);
      if (!result) return 0;
      commitRole(result.role, result.copiedIds);
      return result.copiedIds.length;
    },
    [commitRole, insertDraftSettings, roleRef]
  );

  const replaceDecorationGroupBatch = useCallback(
    (replaceGroupId: string | null, decorations: DecorationLayer[], groupName: string) => {
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.mergeBatch);
      const result = replaceDecorationGroupBatchIntoRole(
        roleRef.current,
        replaceGroupId,
        decorations,
        groupName,
        settings
      );
      if (!result) return { count: 0, groupId: null };
      if (replaceGroupId && result.groupId && collapsedGroupIdsRef.current.has(replaceGroupId)) {
        addCollapsedGroupIds([result.groupId]);
      }
      commitRole(result.role, result.copiedIds);
      return { count: result.copiedIds.length, groupId: result.groupId };
    },
    [addCollapsedGroupIds, collapsedGroupIdsRef, commitRole, insertDraftSettings, roleRef]
  );

  return useMemo(
    () => ({
      mergeImportedRole,
      insertDecorationBatch,
      replaceDecorationGroupBatch
    }),
    [insertDecorationBatch, mergeImportedRole, replaceDecorationGroupBatch]
  );
}
