import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { camps, createDefaultRole } from '../mock/options';
import type { RoleCollabBridge } from '../types/collab';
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
  collabBridge,
  role,
  roleRef,
  setRoleDirect,
  collapsedGroupIdsRef,
  toggleGroupCollapsed,
  replaceCollapsedGroupIds,
  addCollapsedGroupIds,
  insertDraftSettings,
  setSelectedTab
}: {
  globalHistory: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(nextRole: RoleDocument): void;
  collapsedGroupIdsRef: MutableRefObject<ReadonlySet<string>>;
  toggleGroupCollapsed(groupId: string): void;
  replaceCollapsedGroupIds(ids?: readonly string[]): void;
  addCollapsedGroupIds(ids?: readonly string[]): void;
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
    collabBridge,
    role,
    roleRef,
    setRoleDirect,
    replaceCollapsedGroupIds,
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
    transientTransformBeforeRef,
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
    updateGroupRole,
    toggleGroupCollapsed
  });

  const layerCommands = useRoleLayerCommands({
    roleRef,
    collapsedGroupIdsRef,
    selectedDecorationIds,
    selectedLayerIds,
    commitRole,
    commitRoleUpdatePreservingSelection
  });

  const mergeCommands = useRoleMergeCommands({
    roleRef,
    collapsedGroupIdsRef,
    insertDraftSettings,
    commitRole,
    addCollapsedGroupIds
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
