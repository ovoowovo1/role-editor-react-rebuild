import { useCallback, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { DecorationLayer, EditorClipboardItem, RoleDocument } from '../types/role';
import { copiedClipboardItems, roleWithPastedBaseClipboard } from '../lib/editor/editorDecorationMutations';
import { insertDecorations, settingsForScope, type InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import { syncGroups, touch } from '../lib/editor/editorRoleUtils';
import {
  centeredMirroredCopiedDecorations,
  clipboardDecorationsFromSelection,
  mirroredCopiedDecorations,
  pasteLocalClipboardIntoRole
} from '../lib/editor/editorRoleCommands';

interface UseRoleClipboardCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  insertDraftSettings: InsertDraftSettings;
  selectedDecorationIds: string[];
  stableSelectedDecorations: DecorationLayer[];
  baseSelectedDecorations: DecorationLayer[];
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
}

export function useRoleClipboardCommands({
  roleRef,
  insertDraftSettings,
  selectedDecorationIds,
  stableSelectedDecorations,
  baseSelectedDecorations,
  commitRole
}: UseRoleClipboardCommandsOptions) {
  const pasteCountRef = useRef(0);
  const [baseClipboard, setBaseClipboard] = useState<EditorClipboardItem[]>([]);
  const [localClipboard, setLocalClipboard] = useState<DecorationLayer[]>([]);

  const copySelected = useCallback(() => {
    if (!stableSelectedDecorations.length && !baseSelectedDecorations.length) return;
    if (stableSelectedDecorations.length) {
      setLocalClipboard(clipboardDecorationsFromSelection(stableSelectedDecorations));
    }
    setBaseClipboard(copiedClipboardItems(baseSelectedDecorations));
    pasteCountRef.current = 0;
  }, [baseSelectedDecorations, stableSelectedDecorations]);

  const pasteClipboard = useCallback(() => {
    if (!localClipboard.length) {
      if (!baseClipboard.length) return;
      const pasteCountBefore = pasteCountRef.current;
      pasteCountRef.current = pasteCountBefore + 1;
      const offset = (pasteCountBefore + 1) * 8;
      const result = roleWithPastedBaseClipboard(roleRef.current, baseClipboard, selectedDecorationIds, offset);
      if (!result) return;
      commitRole(syncGroups(touch(result.role)), result.pastedIds);
      return;
    }

    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const result = pasteLocalClipboardIntoRole(roleRef.current, localClipboard, settings);
    if (!result) return;
    commitRole(result.role, result.pastedIds);
  }, [
    baseClipboard,
    commitRole,
    insertDraftSettings,
    localClipboard,
    roleRef,
    selectedDecorationIds
  ]);

  const mirrorCopyHorizontalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = mirroredCopiedDecorations(stableSelectedDecorations, 'horizontal');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(nextRole, copied.map((item) => item.id));
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  const mirrorCopyVerticalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = mirroredCopiedDecorations(stableSelectedDecorations, 'vertical');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(nextRole, copied.map((item) => item.id));
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  const centerMirrorCopyHorizontalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = centeredMirroredCopiedDecorations(stableSelectedDecorations, 'horizontal');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(nextRole, copied.map((item) => item.id));
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  const centerMirrorCopyVerticalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = centeredMirroredCopiedDecorations(stableSelectedDecorations, 'vertical');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(nextRole, copied.map((item) => item.id));
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  return {
    clipboardCount: localClipboard.length || baseClipboard.length,
    copySelected,
    pasteClipboard,
    mirrorCopyHorizontalSelected,
    mirrorCopyVerticalSelected,
    centerMirrorCopyHorizontalSelected,
    centerMirrorCopyVerticalSelected
  };
}
