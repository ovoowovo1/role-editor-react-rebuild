import { useCallback, useMemo, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { DecorationLayer, RoleDocument } from '../types/role';
import { insertDecorations, settingsForScope, type InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import {
  centeredMirroredCopiedDecorations,
  clipboardDecorationsFromSelection,
  mirroredCopiedDecorations,
  pasteLocalClipboardIntoRole
} from '../lib/editor/editorRoleCommands';

interface UseRoleClipboardCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  insertDraftSettings: InsertDraftSettings;
  stableSelectedDecorations: DecorationLayer[];
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
}

export function useRoleClipboardCommands({ roleRef, insertDraftSettings, stableSelectedDecorations, commitRole }: UseRoleClipboardCommandsOptions) {
  const [localClipboard, setLocalClipboard] = useState<DecorationLayer[]>([]);

  const copySelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    setLocalClipboard(clipboardDecorationsFromSelection(stableSelectedDecorations));
  }, [stableSelectedDecorations]);

  const pasteClipboard = useCallback(() => {
    if (!localClipboard.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const result = pasteLocalClipboardIntoRole(roleRef.current, localClipboard, settings);
    if (!result) return;
    commitRole(result.role, result.pastedIds);
  }, [commitRole, insertDraftSettings, localClipboard, roleRef]);

  const mirrorCopyHorizontalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = mirroredCopiedDecorations(stableSelectedDecorations, 'horizontal');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(
      nextRole,
      copied.map(item => item.id)
    );
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  const mirrorCopyVerticalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = mirroredCopiedDecorations(stableSelectedDecorations, 'vertical');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(
      nextRole,
      copied.map(item => item.id)
    );
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  const centerMirrorCopyHorizontalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = centeredMirroredCopiedDecorations(stableSelectedDecorations, 'horizontal');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(
      nextRole,
      copied.map(item => item.id)
    );
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  const centerMirrorCopyVerticalSelected = useCallback(() => {
    if (!stableSelectedDecorations.length) return;
    const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
    const copied = centeredMirroredCopiedDecorations(stableSelectedDecorations, 'vertical');
    const nextRole = insertDecorations(roleRef.current, copied, settings);
    commitRole(
      nextRole,
      copied.map(item => item.id)
    );
  }, [commitRole, insertDraftSettings, roleRef, stableSelectedDecorations]);

  const clipboardCount = localClipboard.length;

  return useMemo(
    () => ({
      clipboardCount,
      copySelected,
      pasteClipboard,
      mirrorCopyHorizontalSelected,
      mirrorCopyVerticalSelected,
      centerMirrorCopyHorizontalSelected,
      centerMirrorCopyVerticalSelected
    }),
    [
      centerMirrorCopyHorizontalSelected,
      centerMirrorCopyVerticalSelected,
      clipboardCount,
      copySelected,
      mirrorCopyHorizontalSelected,
      mirrorCopyVerticalSelected,
      pasteClipboard
    ]
  );
}
