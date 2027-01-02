import { useLayoutEffect, useMemo, useRef } from 'react';
import { EDITOR_STAGE_MAX_SCALE, EDITOR_STAGE_MIN_SCALE } from '../constants/editor';
import { layerIndex } from '../lib/editor/decorationEdits';
import type { InsertDraftPlacement, InsertDraftScopes, InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import { EMPTY_LOCK_RESOLUTION, type LayerViewState, resolveEffectiveLocksForRole } from '../lib/editor/layerViewState';
import type { RoleCollabBridge } from '../types/collab';
import { useEditorCommands } from './useEditorCommands';
import { useEditorDerivedState } from './useEditorDerivedState';
import { useEditorState } from './useEditorState';
import { type GlobalHistoryController, useOptionalGlobalHistory } from './useGlobalHistory';

export type { InsertDraftPlacement, InsertDraftScopes, InsertDraftSettings };

export interface UseRoleEditorOptions {
  history?: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
  layerViewState?: LayerViewState;
}

export function useRoleEditor(options: UseRoleEditorOptions = {}) {
  const globalHistory = useOptionalGlobalHistory(options.history);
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
    // biome-ignore lint/correctness/useExhaustiveDependencies: decoIndex + groups capture structural membership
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

  const {
    stableSelectedIds,
    stableSelectedDecorations,
    editValues,
    selectionScaleMin,
    selectionScaleMax,
    selectionRatioMin,
    selectionRatioMax,
    clipboardCount,
    canUndo,
    canRedo,
    methods
  } = commands;

  return useMemo(
    () => ({
      role,
      roleRef,
      setRoleDirect,
      selectedTab,
      setSelectedTab,
      selectedDecorationIds: stableSelectedIds,
      selectedDecorations: stableSelectedDecorations,
      visibleOptionsByTab: derived.visibleOptionsByTab,
      groups: role.groups ?? [],
      collapsedGroupIds,
      canGroupSelected: derived.canGroupSelected,
      editValues,
      selectionScaleMin,
      selectionScaleMax,
      selectionRatioMin,
      selectionRatioMax,
      clipboardCount,
      stageScale,
      setStageScale,
      stageMinScale: EDITOR_STAGE_MIN_SCALE,
      stageMaxScale: EDITOR_STAGE_MAX_SCALE,
      canUndo,
      canRedo,
      lockResolution,
      lockedLayerIds: lockResolution.effectiveLockedLayerIds,
      lockedGroupIds: lockResolution.effectiveLockedGroupIds,
      insertDraftSettings,
      setInsertDraftSettings,
      ...methods
    }),
    [
      canRedo,
      canUndo,
      clipboardCount,
      collapsedGroupIds,
      derived,
      editValues,
      insertDraftSettings,
      lockResolution,
      methods,
      role,
      roleRef,
      selectedTab,
      selectionRatioMax,
      selectionRatioMin,
      selectionScaleMax,
      selectionScaleMin,
      setInsertDraftSettings,
      setRoleDirect,
      setSelectedTab,
      setStageScale,
      stableSelectedDecorations,
      stableSelectedIds,
      stageScale
    ]
  );
}
