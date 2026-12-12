import { useCallback, useEffect, useRef, useState } from 'react';
import {
  EDITOR_STAGE_MAX_SCALE,
  EDITOR_STAGE_MIN_SCALE,
  EDITOR_STAGE_SCALE_STEP
} from '../constants/editor';
import { createDefaultRole } from '../mock/options';
import type { PartTab, RoleDocument } from '../types/role';
import { clamp } from '../lib/math';
import {
  DEFAULT_INSERT_SETTINGS,
  sanitizeInsertDraftSettings,
  type InsertDraftSettings
} from '../lib/editor/editorInsertSettings';

export function useEditorState() {
  const [role, setRoleState] = useState<RoleDocument>(() => createDefaultRole());
  const roleRef = useRef(role);
  const [collapsedGroupIds, setCollapsedGroupIdsState] = useState<ReadonlySet<string>>(() => new Set());
  const collapsedGroupIdsRef = useRef<ReadonlySet<string>>(collapsedGroupIds);
  const [selectedTab, setSelectedTab] = useState<PartTab>('deco');
  const [stageScale, setStageScaleState] = useState(EDITOR_STAGE_MIN_SCALE);
  const [insertDraftSettings, setInsertDraftSettingsState] = useState<InsertDraftSettings>(DEFAULT_INSERT_SETTINGS);

  useEffect(() => {
    collapsedGroupIdsRef.current = collapsedGroupIds;
  }, [collapsedGroupIds]);

  const setRoleDirect = useCallback((nextRole: RoleDocument) => {
    // A passive effect from an earlier render must not roll this reference back.
    roleRef.current = nextRole;
    setRoleState(nextRole);
  }, []);

  const toggleGroupCollapsed = useCallback((groupId: string) => {
    const next = new Set(collapsedGroupIdsRef.current);
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    collapsedGroupIdsRef.current = next;
    setCollapsedGroupIdsState(next);
  }, []);

  const replaceCollapsedGroupIds = useCallback((ids?: readonly string[]) => {
    const next = new Set(ids ?? []);
    collapsedGroupIdsRef.current = next;
    setCollapsedGroupIdsState(next);
  }, []);

  const addCollapsedGroupIds = useCallback((ids?: readonly string[]) => {
    if (!ids?.length) return;
    const next = new Set(collapsedGroupIdsRef.current);
    let changed = false;
    for (const id of ids) {
      if (!next.has(id)) {
        next.add(id);
        changed = true;
      }
    }
    if (!changed) return;
    collapsedGroupIdsRef.current = next;
    setCollapsedGroupIdsState(next);
  }, []);

  const setStageScale = useCallback((value: number) => {
    const steppedValue = Math.round(value / EDITOR_STAGE_SCALE_STEP) * EDITOR_STAGE_SCALE_STEP;
    setStageScaleState(clamp(steppedValue, EDITOR_STAGE_MIN_SCALE, EDITOR_STAGE_MAX_SCALE));
  }, []);

  const setInsertDraftSettings = useCallback((settings: InsertDraftSettings) => {
    setInsertDraftSettingsState(sanitizeInsertDraftSettings(settings));
  }, []);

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
