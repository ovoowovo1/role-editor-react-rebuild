import { useLayoutEffect, useMemo, useRef } from 'react';
import { EDITOR_STAGE_MAX_SCALE, EDITOR_STAGE_MIN_SCALE } from '../constants/editor';
import type { RoleCollabBridge } from '../types/collab';
import { EMPTY_LOCK_RESOLUTION, resolveEffectiveLocksForRole, type LayerViewState } from '../lib/editor/layerViewState';
import { layerIndex } from '../lib/editor/decorationEdits';
import type { InsertDraftPlacement, InsertDraftScopes, InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import { useEditorCommands } from './useEditorCommands';
import { useEditorDerivedState } from './useEditorDerivedState';
import { useEditorState } from './useEditorState';
import { useGlobalHistory, type GlobalHistoryController } from './useGlobalHistory';

export type { InsertDraftPlacement, InsertDraftScopes, InsertDraftSettings };

export interface UseRoleEditorOptions {
  history?: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
  layerViewState?: LayerViewState;
}

export function useRoleEditor(options: UseRoleEditorOptions = {}) {
  const fallbackHistory = useGlobalHistory();
  const globalHistory = options.history ?? fallbackHistory;
  const collabBridge = options.collabBridge;
  const layerViewState = options.layerViewState;

  const {
    role,
    roleRef,
    setRoleDirect,
    collapsedGroupIds,
    collapsedGroupIdsRef,
    toggleGroupCollapsed,
    replaceCollapsedGroupIds,
    addCollapsedGroupIds,
    selectedTab,
    setSelectedTab,
    stageScale,
    setStageScale,
    insertDraftSettings,
    setInsertDraftSettings
  } = useEditorState();

  const decoIndex = layerIndex(role.decorations);
  const lockedLayerInput = layerViewState?.lockedLayerIds;
  const lockedGroupInput = layerViewState?.lockedGroupIds;
  const lockResolution = useMemo(
    () =>
      lockedLayerInput && lockedGroupInput
        ? resolveEffectiveLocksForRole(role, {
            lockedLayerIds: lockedLayerInput,
            lockedGroupIds: lockedGroupInput
          })
        : EMPTY_LOCK_RESOLUTION,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- decoIndex + groups capture structural membership
    [decoIndex, lockedGroupInput, lockedLayerInput, role.groups]
  );
  const lockedLayerIdsRef = useRef<ReadonlySet<string>>(lockResolution.effectiveLockedLayerIds);
  const lockedGroupIdsRef = useRef<ReadonlySet<string>>(lockResolution.effectiveLockedGroupIds);
  useLayoutEffect(() => {
    lockedLayerIdsRef.current = lockResolution.effectiveLockedLayerIds;
    lockedGroupIdsRef.current = lockResolution.effectiveLockedGroupIds;
  }, [lockResolution.effectiveLockedGroupIds, lockResolution.effectiveLockedLayerIds]);

  const commands = useEditorCommands({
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
    lockedLayerIds: lockResolution.effectiveLockedLayerIds,
    lockedLayerIdsRef,
    lockedGroupIdsRef
  });

  const derived = useEditorDerivedState({
    role,
    selectedLayerIds: commands.selectedLayerIds,
    selectedDecorationIds: commands.rawSelectedDecorationIds,
    lockedLayerIds: lockResolution.effectiveLockedLayerIds
  });

  return useMemo(
    () => ({
      role,
      roleRef,
      setRoleDirect,
      selectedTab,
      setSelectedTab,
      selectedDecorationIds: commands.stableSelectedIds,
      selectedDecorations: commands.stableSelectedDecorations,
      visibleOptionsByTab: derived.visibleOptionsByTab,
      groups: role.groups ?? [],
      collapsedGroupIds,
      canGroupSelected: derived.canGroupSelected,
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
      commitRecovery: commands.commitRecovery,
      lockResolution,
      lockedLayerIds: lockResolution.effectiveLockedLayerIds,
      lockedGroupIds: lockResolution.effectiveLockedGroupIds,
      cancelTransient: commands.cancelTransient,
      applyUndoEntry: commands.applyUndoEntry,
      applyRedoEntry: commands.applyRedoEntry,
      restoreHistorySelection: commands.restoreHistorySelection,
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
    }),
    [
      collapsedGroupIds,
      commands,
      derived,
      lockResolution,
      insertDraftSettings,
      role,
      selectedTab,
      setInsertDraftSettings,
      setSelectedTab,
      setStageScale,
      stageScale
    ]
  );
}
