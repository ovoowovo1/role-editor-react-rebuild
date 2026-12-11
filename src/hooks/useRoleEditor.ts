import { useMemo } from 'react';
import { EDITOR_STAGE_MAX_SCALE, EDITOR_STAGE_MIN_SCALE } from '../constants/editor';
import {
  type InsertDraftPlacement,
  type InsertDraftScopes,
  type InsertDraftSettings
} from '../lib/editor/editorInsertSettings';
import { useEditorCommands } from './useEditorCommands';
import { useEditorDerivedState } from './useEditorDerivedState';
import { useEditorState } from './useEditorState';
import { useGlobalHistory, type GlobalHistoryController } from './useGlobalHistory';

export type { InsertDraftPlacement, InsertDraftScopes, InsertDraftSettings };

export interface UseRoleEditorOptions {
  history?: GlobalHistoryController;
}

export function useRoleEditor(options: UseRoleEditorOptions = {}) {
  const fallbackHistory = useGlobalHistory();
  const globalHistory = options.history ?? fallbackHistory;

  const {
    role,
    roleRef,
    setRoleDirect,
    selectedTab,
    setSelectedTab,
    stageScale,
    setStageScale,
    insertDraftSettings,
    setInsertDraftSettings
  } = useEditorState();

  const commands = useEditorCommands({
    globalHistory,
    role,
    roleRef,
    setRoleDirect,
    insertDraftSettings,
    setSelectedTab
  });

  const derived = useEditorDerivedState({
    role,
    selectedLayerIds: commands.selectedLayerIds,
    selectedDecorationIds: commands.rawSelectedDecorationIds,
    stableSelectedDecorations: commands.stableSelectedDecorations
  });

  return useMemo(() => ({
    role,
    selectedTab,
    setSelectedTab,
    selectedDecorationIds: commands.stableSelectedIds,
    selectedDecorations: commands.stableSelectedDecorations,
    visibleOptionsByTab: derived.visibleOptionsByTab,
    groups: role.groups ?? [],
    groupMap: derived.groupMap,
    canGroupSelected: derived.canGroupSelected,
    canMergeSelected: derived.canMergeSelected,
    editValues: commands.editValues,
    selectionScaleMin: commands.selectionScaleMin,
    selectionScaleMax: commands.selectionScaleMax,
    selectionRatioMin: commands.selectionRatioMin,
    selectionRatioMax: commands.selectionRatioMax,
    clipboardCount: commands.clipboardCount,
    stageScale,
    setStageScale,
    stageMinScale: EDITOR_STAGE_MIN_SCALE,
    stageMaxScale: EDITOR_STAGE_MAX_SCALE,
    canUndo: commands.canUndo,
    canRedo: commands.canRedo,
    beginTransient: commands.beginTransient,
    commitTransient: commands.commitTransient,
    cancelTransient: commands.cancelTransient,
    applyUndoEntry: commands.applyUndoEntry,
    applyRedoEntry: commands.applyRedoEntry,
    undo: commands.undo,
    redo: commands.redo,
    clearRedo: commands.clearRedo,
    insertDraftSettings,
    setInsertDraftSettings,
    choosePart: commands.choosePart,
    updatePartById: commands.updatePartById,
    selectDecoration: commands.selectDecoration,
    clearSelection: commands.clearSelection,
    selectMultipleDecorations: commands.selectMultipleDecorations,
    selectAllDecorations: commands.selectAllDecorations,
    commitDrag: commands.commitDrag,
    updateDecoration: commands.updateDecoration,
    updateSelectedTransform: commands.updateSelectedTransform,
    nudgeSelected: commands.nudgeSelected,
    rotateSelectedBy: commands.rotateSelectedBy,
    scaleSelectedBy: commands.scaleSelectedBy,
    ratioSelectedBy: commands.ratioSelectedBy,
    flipSelected: commands.flipSelected,
    flipSelectedVertical: commands.flipSelectedVertical,
    setSelectedVisible: commands.setSelectedVisible,
    toggleDecorationVisibility: commands.toggleDecorationVisibility,
    selectGroup: commands.selectGroup,
    groupSelected: commands.groupSelected,
    toggleGroupCollapsed: commands.toggleGroupCollapsed,
    renameGroup: commands.renameGroup,
    toggleGroupVisibility: commands.toggleGroupVisibility,
    ungroup: commands.ungroup,
    deleteDecoration: commands.deleteDecoration,
    deleteSelected: commands.deleteSelected,
    copySelected: commands.copySelected,
    pasteClipboard: commands.pasteClipboard,
    mirrorCopyHorizontalSelected: commands.mirrorCopyHorizontalSelected,
    mirrorCopyVerticalSelected: commands.mirrorCopyVerticalSelected,
    centerMirrorCopyHorizontalSelected: commands.centerMirrorCopyHorizontalSelected,
    centerMirrorCopyVerticalSelected: commands.centerMirrorCopyVerticalSelected,
    reorderDecorations: commands.reorderDecorations,
    moveSelectedToBoundary: commands.moveSelectedToBoundary,
    changeCamp: commands.changeCamp,
    changeGender: commands.changeGender,
    newDesign: commands.newDesign,
    importRole: commands.importRole,
    mergeImportedRole: commands.mergeImportedRole,
    insertDecorationBatch: commands.insertDecorationBatch,
    replaceDecorationGroupBatch: commands.replaceDecorationGroupBatch
  }), [
    commands,
    derived,
    insertDraftSettings,
    role,
    selectedTab,
    setInsertDraftSettings,
    setSelectedTab,
    setStageScale,
    stageScale
  ]);
}
