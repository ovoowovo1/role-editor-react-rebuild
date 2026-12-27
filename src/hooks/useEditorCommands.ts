import { useCallback, useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { camps, createDefaultRole } from '../mock/options';
import type { RoleCollabBridge } from '../types/collab';
import type { GenderCode, PartTab, RoleDocument } from '../types/role';
import type { InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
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
  setSelectedTab,
  lockedLayerIds,
  lockedLayerIdsRef,
  lockedGroupIdsRef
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
  lockedLayerIds?: ReadonlySet<string>;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
  lockedGroupIdsRef?: MutableRefObject<ReadonlySet<string>>;
}) {
  const activeRoleTxRef = useRef<ActiveRoleTransaction | null>(null);
  const selection = useRoleSelection({ role, roleRef, activeRoleTxRef, lockedLayerIdsRef });
  const {
    selectedLayerIds,
    setSelectedLayerIds,
    selectedIdsRef,
    selectedDecorationIds,
    stableSelectedIds,
    stableSelectedDecorations,
    baseSelectedDecorations,
    restoreSelection,
    cancelPendingRestore,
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
    activeRoleTxRef,
    restoreSelection,
    cancelPendingRestore
  });

  const {
    canUndo,
    canRedo,
    commitRole,
    commitRolePreservingSelection,
    commitSelectedDeletion,
    commitDirectTranslate,
    commitDirectDecorationPatch,
    commitDirectVisibility,
    commitDirectToggleVisibility,
    applySilentTransformUpdate,
    updateBaseRoleAppearance,
    updateGroupRole,
    importRole,
    withTransformHistory,
    restoreHistorySelection,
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
    activeRoleTxRef,
    insertDraftSettings,
    selectedDecorationIds,
    stableSelectedIds,
    baseSelectedDecorations,
    selectedIdsRef,
    commitRole,
    commitSelectedDeletion,
    commitDirectTranslate,
    commitDirectDecorationPatch,
    commitDirectVisibility,
    commitDirectToggleVisibility,
    applySilentTransformUpdate,
    updateBaseRoleAppearance,
    withTransformHistory,
    lockedLayerIds,
    lockedLayerIdsRef
  });

  const clipboardCommands = useRoleClipboardCommands({
    roleRef,
    insertDraftSettings,
    stableSelectedDecorations,
    commitRole
  });

  const groupCommands = useRoleGroupCommands({
    roleRef,
    selectedLayerIds,
    commitRole,
    commitRolePreservingSelection,
    updateGroupRole,
    toggleGroupCollapsed,
    lockedLayerIdsRef,
    lockedGroupIdsRef
  });

  const layerCommands = useRoleLayerCommands({
    roleRef,
    collapsedGroupIdsRef,
    selectedDecorationIds,
    selectedLayerIds,
    commitRole,
    commitRolePreservingSelection,
    lockedLayerIdsRef,
    lockedGroupIdsRef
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

  return useMemo(
    () => ({
      selectedLayerIds,
      rawSelectedDecorationIds: selectedDecorationIds,
      stableSelectedIds,
      stableSelectedDecorations,
      canUndo,
      canRedo,
      beginTransient,
      commitRecovery: commitRolePreservingSelection,
      commitTransient,
      cancelTransient,
      applyUndoEntry,
      applyRedoEntry,
      restoreHistorySelection,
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
    }),
    [
      selectedLayerIds,
      selectedDecorationIds,
      stableSelectedIds,
      stableSelectedDecorations,
      canUndo,
      canRedo,
      beginTransient,
      commitRolePreservingSelection,
      commitTransient,
      cancelTransient,
      applyUndoEntry,
      applyRedoEntry,
      restoreHistorySelection,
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
      decorationCommands.editValues,
      decorationCommands.selectionScaleMin,
      decorationCommands.selectionScaleMax,
      decorationCommands.selectionRatioMin,
      decorationCommands.selectionRatioMax,
      decorationCommands.choosePart,
      decorationCommands.updatePartById,
      decorationCommands.commitDrag,
      decorationCommands.updateDecoration,
      decorationCommands.updateSelectedTransform,
      decorationCommands.nudgeSelected,
      decorationCommands.rotateSelectedBy,
      decorationCommands.scaleSelectedBy,
      decorationCommands.ratioSelectedBy,
      decorationCommands.flipSelected,
      decorationCommands.flipSelectedVertical,
      decorationCommands.setSelectedVisible,
      decorationCommands.toggleDecorationVisibility,
      decorationCommands.deleteDecoration,
      decorationCommands.deleteSelected,
      clipboardCommands.clipboardCount,
      clipboardCommands.copySelected,
      clipboardCommands.pasteClipboard,
      clipboardCommands.mirrorCopyHorizontalSelected,
      clipboardCommands.mirrorCopyVerticalSelected,
      clipboardCommands.centerMirrorCopyHorizontalSelected,
      clipboardCommands.centerMirrorCopyVerticalSelected,
      groupCommands.groupSelected,
      groupCommands.toggleGroupCollapsed,
      groupCommands.renameGroup,
      groupCommands.toggleGroupVisibility,
      groupCommands.ungroup,
      layerCommands.reorderDecorations,
      layerCommands.moveSelectedToBoundary,
      mergeCommands.mergeImportedRole,
      mergeCommands.insertDecorationBatch,
      mergeCommands.replaceDecorationGroupBatch
    ]
  );
}
