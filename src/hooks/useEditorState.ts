import { useMemo } from 'react';
import { createStoreFieldRef, useEditorStore } from '../store/editorStore';

export function useEditorState() {
  const role = useEditorStore(state => state.role);
  const collapsedGroupIds = useEditorStore(state => state.collapsedGroupIds);
  const selectedTab = useEditorStore(state => state.selectedTab);
  const stageScale = useEditorStore(state => state.stageScale);
  const insertDraftSettings = useEditorStore(state => state.insertDraftSettings);

  const setRoleDirect = useEditorStore(state => state.setRoleDirect);
  const toggleGroupCollapsed = useEditorStore(state => state.toggleGroupCollapsed);
  const replaceCollapsedGroupIds = useEditorStore(state => state.replaceCollapsedGroupIds);
  const addCollapsedGroupIds = useEditorStore(state => state.addCollapsedGroupIds);
  const setSelectedTab = useEditorStore(state => state.setSelectedTab);
  const setStageScale = useEditorStore(state => state.setStageScale);
  const setInsertDraftSettings = useEditorStore(state => state.setInsertDraftSettings);

  // Live Zustand store proxies (single source of truth, zero dual-sync mirrors).
  const roleRef = useMemo(() => createStoreFieldRef('role'), []);
  const collapsedGroupIdsRef = useMemo(() => createStoreFieldRef('collapsedGroupIds'), []);

  return {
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
  };
}
