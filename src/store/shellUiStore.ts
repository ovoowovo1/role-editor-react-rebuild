import { createStore } from 'zustand/vanilla';
import type { TopBarMode } from '../constants/tabs';
import type { BrushFillMask } from '../lib/conversion/brushFillToDeco';
import { removeSelectedPinFromDraft, sameBlackAreaFillGeometry, samePinGeometry, updateActiveZoneDraft } from '../lib/editor/pinDraftGeometry';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL } from '../lib/runtime/actorBodyAnimation';
import {
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview,
  type BlackAreaFillZone,
  EMPTY_BLACK_AREA_FILL_DRAFT,
  getActiveDumpIndex,
  getDumpDrafts,
  withDumpDrafts
} from '../types/blackAreaFill';
import { EMPTY_PIN_OUTLINE_DRAFT, type PinOutlineDraft, type PinOutlineDraftChangeOptions, type PinOutlineInteractionMode } from '../types/pinOutline';
import type { PartTab } from '../types/role';
import type { GlobalHistoryController } from './historyStore';

const PLAYBACK_TOOL_VISIBLE_STORAGE_KEY = 'role-editor:playback-tool-visible';

function readPlaybackToolVisiblePreference(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const stored = window.localStorage.getItem(PLAYBACK_TOOL_VISIBLE_STORAGE_KEY);
    return stored == null ? true : stored !== 'false';
  } catch {
    return true;
  }
}

function writePlaybackToolVisiblePreference(visible: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PLAYBACK_TOOL_VISIBLE_STORAGE_KEY, String(visible));
  } catch {
    // In-memory state remains usable when localStorage is unavailable.
  }
}

function resolveActiveZoneDraft(draft: BlackAreaFillDraft): PinOutlineDraft {
  return draft.activeZone === 'target' ? draft.target : getDumpDrafts(draft)[getActiveDumpIndex(draft)];
}

export interface ShellUiStoreState {
  shortcutsOpen: boolean;
  setShortcutsOpen(open: boolean): void;
  insertSettingsOpen: boolean;
  setInsertSettingsOpen(open: boolean): void;
  weaponAnimationOpen: boolean;
  setWeaponAnimationOpen(open: boolean): void;
  collabDialogOpen: boolean;
  setCollabDialogOpen(open: boolean): void;
  recoveryOpen: boolean;
  setRecoveryOpen(open: boolean): void;
  exportPngOpen: boolean;
  setExportPngOpen(open: boolean): void;

  bodyAnimationLabel: string;
  setBodyAnimationLabel(label: string): void;
  bodyAnimationPlaying: boolean;
  setBodyAnimationPlaying(playing: boolean): void;
  bodyAnimationRestartKey: number;
  setBodyAnimationRestartKey(key: number | ((prev: number) => number)): void;
  playbackToolVisible: boolean;
  togglePlaybackToolVisible(): void;
  facingQuarterTurns: number;
  rotateFacing(): void;
  headGlowAlwaysOn: boolean;
  toggleHeadGlowAlwaysOn(): void;
  stageDecoClickSelect: boolean;
  toggleStageDecoClickSelect(): void;
  restartBodyAnimation(): void;

  pinOutlineDraft: PinOutlineDraft;
  setPinOutlineDraft(nextDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
  applyPinOutlineDraft(nextDraft: PinOutlineDraft): void;
  deleteSelectedPin(): void;
  clearPinOutlineDraft(): void;
  pinOutlineLastGroupId: string | null;
  setPinOutlineLastGroupId(id: string | null): void;

  blackAreaFillDraft: BlackAreaFillDraft;
  blackAreaFillActiveZoneDraft: PinOutlineDraft;
  setBlackAreaFillDraft(nextDraft: BlackAreaFillDraft, options?: PinOutlineDraftChangeOptions): void;
  applyBlackAreaFillDraft(nextDraft: BlackAreaFillDraft): void;
  setBlackAreaFillActiveZone(zone: BlackAreaFillZone): void;
  updateBlackAreaFillActiveZoneDraft(nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
  deleteSelectedBlackAreaFillPin(): void;
  clearBlackAreaFillZone(zone: BlackAreaFillZone): void;
  addBlackAreaFillDumpZone(): void;
  selectBlackAreaFillDumpZone(index: number): void;
  removeBlackAreaFillDumpZone(index: number): void;
  clearBlackAreaFillDraft(): void;
  blackAreaFillLastGroupId: string | null;
  setBlackAreaFillLastGroupId(id: string | null): void;
  blackAreaFillPreview: BlackAreaFillStagePreview | null;
  setBlackAreaFillPreview(preview: BlackAreaFillStagePreview | null): void;

  topBarMode: TopBarMode;
  brushFillActive: boolean;
  setBrushFillActive(active: boolean): void;
  brushFillBrushSize: number;
  setBrushFillBrushSize(size: number): void;
  brushFillMask: BrushFillMask;
  setBrushFillMask(mask: BrushFillMask): void;
  pinOutlineMode: PinOutlineInteractionMode;
  setPinOutlineMode(mode: PinOutlineInteractionMode): void;
  blackAreaFillMode: PinOutlineInteractionMode;
  setBlackAreaFillMode(mode: PinOutlineInteractionMode): void;
  handleTopBarChange(mode: TopBarMode): void;
  clearBrushFillMask(): void;
}

export function createShellUiStore(initialTopBarMode: TopBarMode, getOnPartTabChange: () => (tab: PartTab) => void, getHistory: () => GlobalHistoryController) {
  return createStore<ShellUiStoreState>((set, get) => {
    const applyBlackAreaFillDraft = (nextDraft: BlackAreaFillDraft) => {
      set({
        blackAreaFillDraft: nextDraft,
        blackAreaFillActiveZoneDraft: resolveActiveZoneDraft(nextDraft)
      });
    };

    const commitBlackDraft = (nextDraft: BlackAreaFillDraft, options?: PinOutlineDraftChangeOptions) => {
      const previous = get().blackAreaFillDraft;
      const shouldRecord = options?.recordHistory !== false && !sameBlackAreaFillGeometry(previous, nextDraft);
      if (shouldRecord) {
        getHistory().push({ domain: 'black-area-fill', before: previous, after: nextDraft });
      }
      applyBlackAreaFillDraft(nextDraft);
    };

    const setBlackAreaFillMode = (mode: PinOutlineInteractionMode) => {
      if (mode !== 'off') {
        set({ blackAreaFillMode: mode, brushFillActive: false, pinOutlineMode: 'off' });
      } else {
        set({ blackAreaFillMode: mode, blackAreaFillPreview: null });
      }
    };

    return {
      shortcutsOpen: false,
      setShortcutsOpen: open => set({ shortcutsOpen: open }),
      insertSettingsOpen: false,
      setInsertSettingsOpen: open => set({ insertSettingsOpen: open }),
      weaponAnimationOpen: false,
      setWeaponAnimationOpen: open => set({ weaponAnimationOpen: open }),
      collabDialogOpen: false,
      setCollabDialogOpen: open => set({ collabDialogOpen: open }),
      recoveryOpen: false,
      setRecoveryOpen: open => set({ recoveryOpen: open }),
      exportPngOpen: false,
      setExportPngOpen: open => set({ exportPngOpen: open }),

      bodyAnimationLabel: DEFAULT_ACTOR_BODY_ANIMATION_LABEL,
      setBodyAnimationLabel: label => set({ bodyAnimationLabel: label }),
      bodyAnimationPlaying: false,
      setBodyAnimationPlaying: playing => set({ bodyAnimationPlaying: playing }),
      bodyAnimationRestartKey: 0,
      setBodyAnimationRestartKey: key => set(state => ({ bodyAnimationRestartKey: typeof key === 'function' ? key(state.bodyAnimationRestartKey) : key })),
      playbackToolVisible: readPlaybackToolVisiblePreference(),
      togglePlaybackToolVisible: () =>
        set(state => {
          const next = !state.playbackToolVisible;
          writePlaybackToolVisiblePreference(next);
          return { playbackToolVisible: next };
        }),
      facingQuarterTurns: 0,
      rotateFacing: () => set(state => ({ facingQuarterTurns: (state.facingQuarterTurns + 1) % 4 })),
      headGlowAlwaysOn: false,
      toggleHeadGlowAlwaysOn: () => set(state => ({ headGlowAlwaysOn: !state.headGlowAlwaysOn })),
      stageDecoClickSelect: true,
      toggleStageDecoClickSelect: () => set(state => ({ stageDecoClickSelect: !state.stageDecoClickSelect })),
      restartBodyAnimation: () => set(state => ({ bodyAnimationRestartKey: state.bodyAnimationRestartKey + 1, bodyAnimationPlaying: false })),

      pinOutlineDraft: EMPTY_PIN_OUTLINE_DRAFT,
      applyPinOutlineDraft: nextDraft => set({ pinOutlineDraft: nextDraft }),
      setPinOutlineDraft: (nextDraft, options) => {
        const previous = get().pinOutlineDraft;
        const shouldRecord = options?.recordHistory !== false && !samePinGeometry(previous, nextDraft);
        if (shouldRecord) {
          getHistory().push({ domain: 'pin-outline', before: previous, after: nextDraft });
        }
        set({ pinOutlineDraft: nextDraft });
      },
      deleteSelectedPin: () => {
        const draft = get().pinOutlineDraft;
        const nextDraft = removeSelectedPinFromDraft(draft);
        if (!nextDraft) return;
        getHistory().push({ domain: 'pin-outline', before: draft, after: nextDraft });
        set({ pinOutlineDraft: nextDraft });
      },
      clearPinOutlineDraft: () => {
        const previous = get().pinOutlineDraft;
        if (previous.pins.length > 0) {
          getHistory().push({ domain: 'pin-outline', before: previous, after: EMPTY_PIN_OUTLINE_DRAFT });
          set({ pinOutlineDraft: EMPTY_PIN_OUTLINE_DRAFT, pinOutlineLastGroupId: null });
        } else {
          set({ pinOutlineLastGroupId: null });
        }
      },
      pinOutlineLastGroupId: null,
      setPinOutlineLastGroupId: id => set({ pinOutlineLastGroupId: id }),

      blackAreaFillDraft: EMPTY_BLACK_AREA_FILL_DRAFT,
      blackAreaFillActiveZoneDraft: resolveActiveZoneDraft(EMPTY_BLACK_AREA_FILL_DRAFT),
      setBlackAreaFillDraft: commitBlackDraft,
      applyBlackAreaFillDraft,
      setBlackAreaFillActiveZone: zone => {
        const current = get().blackAreaFillDraft;
        if (current.activeZone === zone) return;
        applyBlackAreaFillDraft({ ...current, activeZone: zone });
      },
      updateBlackAreaFillActiveZoneDraft: (nextZoneDraft, options) => {
        commitBlackDraft(updateActiveZoneDraft(get().blackAreaFillDraft, nextZoneDraft), options);
      },
      deleteSelectedBlackAreaFillPin: () => {
        const draft = get().blackAreaFillDraft;
        const active = resolveActiveZoneDraft(draft);
        const next = removeSelectedPinFromDraft(active);
        if (next) commitBlackDraft(updateActiveZoneDraft(draft, next));
      },
      clearBlackAreaFillZone: zone => {
        const draft = get().blackAreaFillDraft;
        const active = zone === 'target' ? draft.target : getDumpDrafts(draft)[getActiveDumpIndex(draft)];
        if (active.pins.length) commitBlackDraft(updateActiveZoneDraft(draft, EMPTY_PIN_OUTLINE_DRAFT, zone));
      },
      addBlackAreaFillDumpZone: () => {
        const previous = get().blackAreaFillDraft;
        const dumps = [...getDumpDrafts(previous), EMPTY_PIN_OUTLINE_DRAFT];
        commitBlackDraft(withDumpDrafts({ ...previous, activeZone: 'dump' }, dumps, dumps.length - 1));
      },
      selectBlackAreaFillDumpZone: index => {
        const current = get().blackAreaFillDraft;
        const dumps = getDumpDrafts(current);
        const safeIndex = Math.max(0, Math.min(index, dumps.length - 1));
        if (current.activeZone === 'dump' && getActiveDumpIndex(current) === safeIndex) return;
        applyBlackAreaFillDraft(withDumpDrafts({ ...current, activeZone: 'dump' }, dumps, safeIndex));
      },
      removeBlackAreaFillDumpZone: index => {
        const previous = get().blackAreaFillDraft;
        const dumps = getDumpDrafts(previous);
        if (index < 0 || index >= dumps.length) return;
        let nextDraft: BlackAreaFillDraft;
        if (dumps.length <= 1) {
          if (dumps[0].pins.length === 0) return;
          nextDraft = withDumpDrafts(previous, [EMPTY_PIN_OUTLINE_DRAFT], 0);
        } else {
          const nextDumps = dumps.filter((_, i) => i !== index);
          const currentIdx = getActiveDumpIndex(previous);
          const nextIdx = index < currentIdx ? currentIdx - 1 : Math.min(currentIdx, nextDumps.length - 1);
          nextDraft = withDumpDrafts(previous, nextDumps, nextIdx);
        }
        commitBlackDraft(nextDraft);
      },
      clearBlackAreaFillDraft: () => {
        const previous = get().blackAreaFillDraft;
        const hasAnyDumpPins = getDumpDrafts(previous).some(d => d.pins.length > 0);
        if (previous.target.pins.length > 0 || hasAnyDumpPins) {
          commitBlackDraft({ ...EMPTY_BLACK_AREA_FILL_DRAFT, activeZone: previous.activeZone });
        }
        set({ blackAreaFillLastGroupId: null });
      },
      blackAreaFillLastGroupId: null,
      setBlackAreaFillLastGroupId: id => set({ blackAreaFillLastGroupId: id }),
      blackAreaFillPreview: null,
      setBlackAreaFillPreview: preview => set({ blackAreaFillPreview: preview }),

      topBarMode: initialTopBarMode,
      brushFillActive: false,
      setBrushFillActive: active =>
        set(active ? { brushFillActive: true, pinOutlineMode: 'off', blackAreaFillMode: 'off', blackAreaFillPreview: null } : { brushFillActive: false }),
      brushFillBrushSize: 18,
      setBrushFillBrushSize: size => set({ brushFillBrushSize: size }),
      brushFillMask: { points: [] },
      setBrushFillMask: mask => set({ brushFillMask: mask }),
      pinOutlineMode: 'off',
      setPinOutlineMode: mode =>
        set(
          mode !== 'off' ? { pinOutlineMode: mode, brushFillActive: false, blackAreaFillMode: 'off', blackAreaFillPreview: null } : { pinOutlineMode: 'off' }
        ),
      blackAreaFillMode: 'off',
      setBlackAreaFillMode,
      handleTopBarChange: mode => {
        if (mode !== 'extra') {
          set({
            topBarMode: mode,
            brushFillActive: false,
            pinOutlineMode: 'off',
            blackAreaFillMode: 'off',
            blackAreaFillPreview: null
          });
        } else {
          set({ topBarMode: mode });
        }
        if (mode !== 'colorBlock' && mode !== 'extra') {
          getOnPartTabChange()(mode);
        }
      },
      clearBrushFillMask: () => set({ brushFillMask: { points: [] } })
    };
  });
}
