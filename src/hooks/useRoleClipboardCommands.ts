import type { MutableRefObject } from 'react';
import { useState } from 'react';
import { type InsertDraftSettings, insertDecorations, settingsForScope } from '../lib/editor/editorInsertSettings';
import {
  centeredMirroredCopiedDecorations,
  clipboardDecorationsFromSelection,
  mirroredCopiedDecorations,
  pasteLocalClipboardIntoRole
} from '../lib/editor/editorRoleCommands';
import type { DecorationLayer, RoleDocument } from '../types/role';
import { useStableController } from './useStableController';

interface UseRoleClipboardCommandsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  insertDraftSettings: InsertDraftSettings;
  stableSelectedDecorations: DecorationLayer[];
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
}

export function useRoleClipboardCommands(options: UseRoleClipboardCommandsOptions) {
  const [localClipboard, setLocalClipboard] = useState<DecorationLayer[]>([]);
  const actions = useStableController({ ...options, localClipboard }, get => ({
    copySelected() {
      const { stableSelectedDecorations } = get();
      if (!stableSelectedDecorations.length) return;
      setLocalClipboard(clipboardDecorationsFromSelection(stableSelectedDecorations));
    },
    pasteClipboard() {
      const { roleRef, insertDraftSettings, localClipboard: clip, commitRole } = get();
      if (!clip.length) return;
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
      const result = pasteLocalClipboardIntoRole(roleRef.current, clip, settings);
      if (!result) return;
      commitRole(result.role, result.pastedIds);
    },
    mirrorCopyHorizontalSelected() {
      const { roleRef, insertDraftSettings, stableSelectedDecorations, commitRole } = get();
      if (!stableSelectedDecorations.length) return;
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
      const copied = mirroredCopiedDecorations(stableSelectedDecorations, 'horizontal');
      commitRole(
        insertDecorations(roleRef.current, copied, settings),
        copied.map(item => item.id)
      );
    },
    mirrorCopyVerticalSelected() {
      const { roleRef, insertDraftSettings, stableSelectedDecorations, commitRole } = get();
      if (!stableSelectedDecorations.length) return;
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
      const copied = mirroredCopiedDecorations(stableSelectedDecorations, 'vertical');
      commitRole(
        insertDecorations(roleRef.current, copied, settings),
        copied.map(item => item.id)
      );
    },
    centerMirrorCopyHorizontalSelected() {
      const { roleRef, insertDraftSettings, stableSelectedDecorations, commitRole } = get();
      if (!stableSelectedDecorations.length) return;
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
      const copied = centeredMirroredCopiedDecorations(stableSelectedDecorations, 'horizontal');
      commitRole(
        insertDecorations(roleRef.current, copied, settings),
        copied.map(item => item.id)
      );
    },
    centerMirrorCopyVerticalSelected() {
      const { roleRef, insertDraftSettings, stableSelectedDecorations, commitRole } = get();
      if (!stableSelectedDecorations.length) return;
      const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.copy);
      const copied = centeredMirroredCopiedDecorations(stableSelectedDecorations, 'vertical');
      commitRole(
        insertDecorations(roleRef.current, copied, settings),
        copied.map(item => item.id)
      );
    }
  }));

  return {
    clipboardCount: localClipboard.length,
    ...actions
  };
}
