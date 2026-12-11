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
  const [selectedTab, setSelectedTab] = useState<PartTab>('deco');
  const [stageScale, setStageScaleState] = useState(EDITOR_STAGE_MIN_SCALE);
  const [insertDraftSettings, setInsertDraftSettingsState] = useState<InsertDraftSettings>(DEFAULT_INSERT_SETTINGS);

  useEffect(() => {
    roleRef.current = role;
  }, [role]);

  const setRoleDirect = useCallback((nextRole: RoleDocument) => {
    roleRef.current = nextRole;
    setRoleState(nextRole);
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
    selectedTab,
    setSelectedTab,
    stageScale,
    setStageScale,
    insertDraftSettings,
    setInsertDraftSettings
  };
}
