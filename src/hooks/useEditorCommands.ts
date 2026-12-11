import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { camps, createDefaultRole } from '../mock/options';
import type { GenderCode, PartTab, RoleDocument } from '../types/role';
import type { InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import type { GlobalHistoryController } from './useGlobalHistory';
import { useRoleClipboardCommands } from './useRoleClipboardCommands';
import { useRoleDecorationCommands } from './useRoleDecorationCommands';
import { useRoleHistoryController } from './useRoleHistoryController';
import { useRoleGroupCommands } from './useRoleGroupCommands';
import { useRoleLayerCommands } from './useRoleLayerCommands';
import { useRoleMergeCommands } from './useRoleMergeCommands';
import { useRoleSelection } from './useRoleSelection';

export function useEditorCommands({
  globalHistory,
  role,
  roleRef,
  setRoleDirect,
  insertDraftSettings,
  setSelectedTab
}: {
  globalHistory: GlobalHistoryController;
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(nextRole: RoleDocument): void;
  insertDraftSettings: InsertDraftSettings;
  setSelectedTab: Dispatch<SetStateAction<PartTab>>;
}) {
  const selection = useRoleSelection({ role, roleRef });
  const {
    selectedLayerIds,
    setSelectedLayerIds,
    selectedIdsRef,
    transientBeforeRef,
    transientTransformBeforeRef,
    transientSelectionBeforeRef,
    selectedDecorationIds,
    stableSelectedIds,
    stableSelectedDecorations,
    baseSelectedDecorations,
    restoreSelection,
    selectDecoration,
    clearSelection,
    selectMultipleDecorations,
    selectAllDecorations,
    selectGroup
  } = selection;

  const roleHistoryController = useRoleHistoryController({
    globalHistory,
    role,
    roleRef,
    setRoleDirect,
    stableSelectedIds,
    selectedIdsRef,
    setSelectedLayerIds,
    transientBeforeRef,
    transientTransformBeforeRef,
    transientSelectionBeforeRef,
    restoreSelection
  });

  const {
    canUndo,
    canRedo,
    commitRole,
    commitRoleUpdate,
    commitRoleUpdatePreservingSelection,
    applySilentRoleUpdate,
    applySilentTransformUpdate,
    updateBaseRoleAppearance,
    updateGroupRole,
    importRole,
    recordRoleHistoryEntry,
    withTransformHistory,
    applyUndoEntry,
    applyRedoEntry,
    undo,
    redo,
    clearRedo,
    beginTransient,
    commitTransient,
    cancelTransient
  } = roleHistoryController;

  const decorationCommands = useRoleDecorationCommands({
    role,
    roleRef,
    insertDraftSettings,
    selectedDecorationIds,
    stableSelectedIds,
    baseSelectedDecorations,
    selectedIdsRef,
    commitRole,
    commitRoleUpdate,
    recordRoleHistoryEntry,
    restoreSelection,
    applySilentRoleUpdate,
    applySilentTransformUpdate,
    updateBaseRoleAppearance,
    withTransformHistory,
    setRoleDirect
  });

  const clipboardCommands = useRoleClipboardCommands({
    roleRef,
    insertDraftSettings,
    selectedDecorationIds,
    stableSelectedDecorations,
    baseSelectedDecorations,
    commitRole
  });

  const groupCommands = useRoleGroupCommands({
    role,
    roleRef,
    selectedLayerIds,
    commitRole,
    commitRoleUpdatePreservingSelection,
    updateGroupRole
  });

  const layerCommands = useRoleLayerCommands({
    roleRef,
    selectedDecorationIds,
    selectedLayerIds,
    commitRole,
    commitRoleUpdatePreservingSelection
  });

  const mergeCommands = useRoleMergeCommands({
    roleRef,
    insertDraftSettings,
    commitRole
  });

  const changeCamp = useCallback(
    (camp: string) => updateBaseRoleAppearance({ type: 'camp', camp }),
    [updateBaseRoleAppearance]
  );

  const changeGender = useCallback(
    (gender: GenderCode) => updateBaseRoleAppearance({ type: 'gender', gender }),
    [updateBaseRoleAppearance]
  );

  const newDesign = useCallback(() => {
    importRole(createDefaultRole(camps[0].code, 'male'));
    setSelectedTab('deco');
  }, [importRole, setSelectedTab]);

  return {
    selectedLayerIds,
    rawSelectedDecorationIds: selectedDecorationIds,
    stableSelectedIds,
    stableSelectedDecorations,
    canUndo,
    canRedo,
    beginTransient,
    commitTransient,
    cancelTransient,
    applyUndoEntry,
    applyRedoEntry,
    undo,
    redo,
    clearRedo,
    importRole,
    selectDecoration,
    clearSelection,
    selectMultipleDecorations,
    selectAllDecorations,
    selectGroup,
    changeCamp,
    changeGender,
    newDesign,
    ...decorationCommands,
    ...clipboardCommands,
    ...groupCommands,
    ...layerCommands,
    ...mergeCommands
  };
}
