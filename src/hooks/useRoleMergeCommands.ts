import type { MutableRefObject } from 'react';
import { insertDecorationBatchIntoRole, mergeImportedDecorationsIntoRole, replaceDecorationGroupBatchIntoRole } from '../lib/editor/editorImportMerge';
import { type InsertDraftSettings, settingsForScope } from '../lib/editor/editorInsertSettings';
import type { DecorationLayer, RoleDocument } from '../types/role';
import { useStableController } from './useStableController';

interface UseRoleMergeCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  collapsedGroupIdsRef: MutableRefObject<ReadonlySet<string>>;
  insertDraftSettings: InsertDraftSettings;
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
  addCollapsedGroupIds(ids?: readonly string[]): void;
}

export function useRoleMergeCommands(options: UseRoleMergeCommandsOptions) {
  return useStableController(options, get => ({
    mergeImportedRole(incoming: RoleDocument, incomingCollapsedGroupIds?: readonly string[]) {
      const { insertDraftSettings, roleRef, addCollapsedGroupIds, commitRole } = get();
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
    insertDecorationBatch(decorations: DecorationLayer[], groupName: string) {
      const { insertDraftSettings, roleRef, commitRole } = get();
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.mergeBatch);
      const result = insertDecorationBatchIntoRole(roleRef.current, decorations, groupName, settings);
      if (!result) return 0;
      commitRole(result.role, result.copiedIds);
      return result.copiedIds.length;
    },
    replaceDecorationGroupBatch(replaceGroupId: string | null, decorations: DecorationLayer[], groupName: string) {
      const { insertDraftSettings, roleRef, collapsedGroupIdsRef, addCollapsedGroupIds, commitRole } = get();
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.mergeBatch);
      const result = replaceDecorationGroupBatchIntoRole(roleRef.current, replaceGroupId, decorations, groupName, settings);
      if (!result) return { count: 0, groupId: null };
      if (replaceGroupId && result.groupId && collapsedGroupIdsRef.current.has(replaceGroupId)) {
        addCollapsedGroupIds([result.groupId]);
      }
      commitRole(result.role, result.copiedIds);
      return { count: result.copiedIds.length, groupId: result.groupId };
    }
  }));
}
