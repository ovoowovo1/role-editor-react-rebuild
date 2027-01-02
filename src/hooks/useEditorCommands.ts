import { type Dispatch, type MutableRefObject, type SetStateAction, useRef } from 'react';
import { camps, createDefaultRole } from '../data/options';
import type { InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import type { RoleCollabBridge } from '../types/collab';
import type { GenderCode, PartTab, RoleDocument } from '../types/role';
import type { GlobalHistoryController } from './useGlobalHistory';
import { useRoleClipboardCommands } from './useRoleClipboardCommands';
import { useRoleDecorationCommands } from './useRoleDecorationCommands';
import { useRoleGroupCommands } from './useRoleGroupCommands';
import { useRoleHistoryController } from './useRoleHistoryController';
import { useRoleLayerCommands } from './useRoleLayerCommands';
import { useRoleMergeCommands } from './useRoleMergeCommands';
import { useRoleSelection } from './useRoleSelection';
import { useStableController } from './useStableController';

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
    cancelPendingRestore
  } = selection;

  const roleHistoryController = useRoleHistoryController({
    globalHistory,
    collabBridge,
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
    applyUndoEntry,
    applyRedoEntry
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

  const topActions = useStableController({ updateBaseRoleAppearance, importRole, setSelectedTab }, get => ({
    changeCamp: (camp: string) => get().updateBaseRoleAppearance({ type: 'camp', camp }),
    changeGender: (gender: GenderCode) => get().updateBaseRoleAppearance({ type: 'gender', gender }),
    newDesign: () => {
      get().importRole(createDefaultRole(camps[0].code, 'male'));
      get().setSelectedTab('deco');
    }
  }));

  const methods = useStableController(
    {
      roleHistoryController,
      selection,
      topActions,
      decorationCommands,
      clipboardCommands,
      groupCommands,
      layerCommands,
      mergeCommands
    },
    get => ({
      beginTransient: (...args: Parameters<typeof roleHistoryController.beginTransient>) => get().roleHistoryController.beginTransient(...args),
      commitRecovery: (...args: Parameters<typeof commitRolePreservingSelection>) => get().roleHistoryController.commitRolePreservingSelection(...args),
      commitTransient: () => get().roleHistoryController.commitTransient(),
      cancelTransient: () => get().roleHistoryController.cancelTransient(),
      applyUndoEntry: (...args: Parameters<typeof applyUndoEntry>) => get().roleHistoryController.applyUndoEntry(...args),
      applyRedoEntry: (...args: Parameters<typeof applyRedoEntry>) => get().roleHistoryController.applyRedoEntry(...args),
      restoreHistorySelection: (ids?: string[]) => get().roleHistoryController.restoreHistorySelection(ids),
      undo: () => get().roleHistoryController.undo(),
      redo: () => get().roleHistoryController.redo(),
      clearRedo: () => get().roleHistoryController.clearRedo(),
      importRole: (...args: Parameters<typeof importRole>) => get().roleHistoryController.importRole(...args),
      selectDecoration: (id: string, additive?: boolean) => get().selection.selectDecoration(id, additive),
      clearSelection: () => get().selection.clearSelection(),
      selectMultipleDecorations: (ids: string[]) => get().selection.selectMultipleDecorations(ids),
      selectAllDecorations: () => get().selection.selectAllDecorations(),
      selectGroup: (groupId: string, additive?: boolean) => get().selection.selectGroup(groupId, additive),
      changeCamp: (camp: string) => get().topActions.changeCamp(camp),
      changeGender: (gender: GenderCode) => get().topActions.changeGender(gender),
      newDesign: () => get().topActions.newDesign(),
      choosePart: (...args: Parameters<typeof decorationCommands.choosePart>) => get().decorationCommands.choosePart(...args),
      updatePartById: (...args: Parameters<typeof decorationCommands.updatePartById>) => get().decorationCommands.updatePartById(...args),
      commitDrag: (...args: Parameters<typeof decorationCommands.commitDrag>) => get().decorationCommands.commitDrag(...args),
      updateDecoration: (...args: Parameters<typeof decorationCommands.updateDecoration>) => get().decorationCommands.updateDecoration(...args),
      updateSelectedTransform: (...args: Parameters<typeof decorationCommands.updateSelectedTransform>) =>
        get().decorationCommands.updateSelectedTransform(...args),
      nudgeSelected: (...args: Parameters<typeof decorationCommands.nudgeSelected>) => get().decorationCommands.nudgeSelected(...args),
      rotateSelectedBy: (...args: Parameters<typeof decorationCommands.rotateSelectedBy>) => get().decorationCommands.rotateSelectedBy(...args),
      scaleSelectedBy: (...args: Parameters<typeof decorationCommands.scaleSelectedBy>) => get().decorationCommands.scaleSelectedBy(...args),
      ratioSelectedBy: (...args: Parameters<typeof decorationCommands.ratioSelectedBy>) => get().decorationCommands.ratioSelectedBy(...args),
      flipSelected: () => get().decorationCommands.flipSelected(),
      flipSelectedVertical: () => get().decorationCommands.flipSelectedVertical(),
      setSelectedVisible: (visible: boolean) => get().decorationCommands.setSelectedVisible(visible),
      toggleDecorationVisibility: (id: string) => get().decorationCommands.toggleDecorationVisibility(id),
      deleteDecoration: (id: string) => get().decorationCommands.deleteDecoration(id),
      deleteSelected: () => get().decorationCommands.deleteSelected(),
      copySelected: () => get().clipboardCommands.copySelected(),
      pasteClipboard: () => get().clipboardCommands.pasteClipboard(),
      mirrorCopyHorizontalSelected: () => get().clipboardCommands.mirrorCopyHorizontalSelected(),
      mirrorCopyVerticalSelected: () => get().clipboardCommands.mirrorCopyVerticalSelected(),
      centerMirrorCopyHorizontalSelected: () => get().clipboardCommands.centerMirrorCopyHorizontalSelected(),
      centerMirrorCopyVerticalSelected: () => get().clipboardCommands.centerMirrorCopyVerticalSelected(),
      groupSelected: () => get().groupCommands.groupSelected(),
      toggleGroupCollapsed: (groupId: string) => get().groupCommands.toggleGroupCollapsed(groupId),
      renameGroup: (groupId: string, name: string) => get().groupCommands.renameGroup(groupId, name),
      toggleGroupVisibility: (groupId: string) => get().groupCommands.toggleGroupVisibility(groupId),
      ungroup: (groupId: string) => get().groupCommands.ungroup(groupId),
      reorderDecorations: (...args: Parameters<typeof layerCommands.reorderDecorations>) => get().layerCommands.reorderDecorations(...args),
      moveSelectedToBoundary: (...args: Parameters<typeof layerCommands.moveSelectedToBoundary>) => get().layerCommands.moveSelectedToBoundary(...args),
      mergeImportedRole: (...args: Parameters<typeof mergeCommands.mergeImportedRole>) => get().mergeCommands.mergeImportedRole(...args),
      insertDecorationBatch: (...args: Parameters<typeof mergeCommands.insertDecorationBatch>) => get().mergeCommands.insertDecorationBatch(...args),
      replaceDecorationGroupBatch: (...args: Parameters<typeof mergeCommands.replaceDecorationGroupBatch>) =>
        get().mergeCommands.replaceDecorationGroupBatch(...args)
    })
  );

  return {
    selectedLayerIds,
    rawSelectedDecorationIds: selectedDecorationIds,
    stableSelectedIds,
    stableSelectedDecorations,
    canUndo,
    canRedo,
    editValues: decorationCommands.editValues,
    selectionScaleMin: decorationCommands.selectionScaleMin,
    selectionScaleMax: decorationCommands.selectionScaleMax,
    selectionRatioMin: decorationCommands.selectionRatioMin,
    selectionRatioMax: decorationCommands.selectionRatioMax,
    clipboardCount: clipboardCommands.clipboardCount,
    methods
  };
}
