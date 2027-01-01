import { create } from 'zustand';
import { devtools, subscribeWithSelector } from 'zustand/middleware';
import { EDITOR_STAGE_MAX_SCALE, EDITOR_STAGE_MIN_SCALE, EDITOR_STAGE_SCALE_STEP } from '../constants/editor';
import { createDefaultRole } from '../data/options';
import { t } from '../i18n';
import { DEFAULT_INSERT_SETTINGS, sanitizeInsertDraftSettings, type InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import { clamp } from '../lib/math';
import type { PartTab, RoleDocument } from '../types/role';

export interface EditorStoreState {
  role: RoleDocument;
  collapsedGroupIds: ReadonlySet<string>;
  selectedTab: PartTab;
  stageScale: number;
  insertDraftSettings: InsertDraftSettings;
  status: string;
  collabDialogOpen: boolean;
  recoveryOpen: boolean;
  exportPngOpen: boolean;

  setRoleDirect(nextRole: RoleDocument): void;
  toggleGroupCollapsed(groupId: string): void;
  replaceCollapsedGroupIds(ids?: readonly string[]): void;
  addCollapsedGroupIds(ids?: readonly string[]): void;
  setSelectedTab(tab: PartTab | ((current: PartTab) => PartTab)): void;
  setStageScale(value: number): void;
  setInsertDraftSettings(settings: InsertDraftSettings): void;
  setStatus(message: string | ((current: string) => string)): void;
  setCollabDialogOpen(open: boolean): void;
  setRecoveryOpen(open: boolean): void;
  setExportPngOpen(open: boolean): void;
  resetEditorStore(): void;
}

function createInitialState() {
  return {
    role: createDefaultRole(),
    collapsedGroupIds: new Set<string>() as ReadonlySet<string>,
    selectedTab: 'deco' as PartTab,
    stageScale: EDITOR_STAGE_MIN_SCALE,
    insertDraftSettings: DEFAULT_INSERT_SETTINGS,
    status: t('status.ready'),
    collabDialogOpen: false,
    recoveryOpen: false,
    exportPngOpen: false
  };
}

export const useEditorStore = create<EditorStoreState>()(
  devtools(
    subscribeWithSelector(set => ({
      ...createInitialState(),

      setRoleDirect(nextRole) {
        set({ role: nextRole }, false, 'editor/setRoleDirect');
      },

      toggleGroupCollapsed(groupId) {
        set(
          state => {
            const next = new Set(state.collapsedGroupIds);
            if (next.has(groupId)) next.delete(groupId);
            else next.add(groupId);
            return { collapsedGroupIds: next };
          },
          false,
          'editor/toggleGroupCollapsed'
        );
      },

      replaceCollapsedGroupIds(ids) {
        set({ collapsedGroupIds: new Set(ids ?? []) }, false, 'editor/replaceCollapsedGroupIds');
      },

      addCollapsedGroupIds(ids) {
        if (!ids?.length) return;
        set(
          state => {
            const next = new Set(state.collapsedGroupIds);
            let changed = false;
            for (const id of ids) {
              if (!next.has(id)) {
                next.add(id);
                changed = true;
              }
            }
            return changed ? { collapsedGroupIds: next } : state;
          },
          false,
          'editor/addCollapsedGroupIds'
        );
      },

      setSelectedTab(tab) {
        set(
          state => ({ selectedTab: typeof tab === 'function' ? tab(state.selectedTab) : tab }),
          false,
          'editor/setSelectedTab'
        );
      },

      setStageScale(value) {
        const steppedValue = Math.round(value / EDITOR_STAGE_SCALE_STEP) * EDITOR_STAGE_SCALE_STEP;
        set({ stageScale: clamp(steppedValue, EDITOR_STAGE_MIN_SCALE, EDITOR_STAGE_MAX_SCALE) }, false, 'editor/setStageScale');
      },

      setInsertDraftSettings(settings) {
        set({ insertDraftSettings: sanitizeInsertDraftSettings(settings) }, false, 'editor/setInsertDraftSettings');
      },

      setStatus(message) {
        set(
          state => ({ status: typeof message === 'function' ? message(state.status) : message }),
          false,
          'shell/setStatus'
        );
      },

      setCollabDialogOpen(open) {
        set({ collabDialogOpen: open }, false, 'shell/setCollabDialogOpen');
      },

      setRecoveryOpen(open) {
        set({ recoveryOpen: open }, false, 'shell/setRecoveryOpen');
      },

      setExportPngOpen(open) {
        set({ exportPngOpen: open }, false, 'shell/setExportPngOpen');
      },

      resetEditorStore() {
        set(createInitialState(), false, 'editor/reset');
      }
    })),
    { name: 'twrole-editor-store', enabled: import.meta.env.DEV }
  )
);

/**
 * Synchronous read-only ref adapter backed by Zustand's `getState()`, eliminating
 * duplicate `useState` + `useRef` mirrors while remaining compatible with existing
 * imperative bridges (PixiJS, Yjs collab, keyboard shortcuts).
 */
export function createStoreFieldRef<K extends keyof EditorStoreState>(key: K): { current: EditorStoreState[K] } {
  return {
    get current() {
      return useEditorStore.getState()[key];
    },
    set current(value: EditorStoreState[K]) {
      useEditorStore.setState({ [key]: value } as Partial<EditorStoreState>);
    }
  };
}
