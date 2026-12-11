import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL } from '../../lib/runtime/actorBodyAnimation';
import type { BrushFillMask } from '../../lib/conversion/brushFillToDeco';
import {
  EMPTY_PIN_OUTLINE_DRAFT,
  type PinOutlineDraft,
  type PinOutlineDraftChangeOptions,
  type PinOutlineInteractionMode
} from '../../types/pinOutline';
import {
  EMPTY_BLACK_AREA_FILL_DRAFT,
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview,
  type BlackAreaFillZone
} from '../../types/blackAreaFill';
import type { PartTab } from '../../types/role';
import type { TopBarMode } from '../../constants/tabs';
import { useGlobalHistory, type GlobalHistoryController } from '../../hooks/useGlobalHistory';

const PLAYBACK_TOOL_VISIBLE_STORAGE_KEY = 'role-editor:playback-tool-visible';

function samePinGeometry(a: PinOutlineDraft, b: PinOutlineDraft): boolean {
  if (a.pins.length !== b.pins.length) return false;
  for (let i = 0; i < a.pins.length; i += 1) {
    const pa = a.pins[i];
    const pb = b.pins[i];
    if (pa.id !== pb.id || pa.x !== pb.x || pa.y !== pb.y) return false;
  }
  const keysA = Object.keys(a.edgesByPinId);
  const keysB = Object.keys(b.edgesByPinId);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const ea = a.edgesByPinId[key];
    const eb = b.edgesByPinId[key];
    if (!eb) return false;
    if (
      ea.mode !== eb.mode ||
      ea.controlX !== eb.controlX ||
      ea.controlY !== eb.controlY ||
      ea.formula !== eb.formula
    ) {
      return false;
    }
  }
  return true;
}

function sameBlackAreaFillGeometry(a: BlackAreaFillDraft, b: BlackAreaFillDraft): boolean {
  return samePinGeometry(a.target, b.target) && samePinGeometry(a.dump, b.dump);
}

function readPlaybackToolVisiblePreference(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const stored = window.localStorage.getItem(PLAYBACK_TOOL_VISIBLE_STORAGE_KEY);
    return stored == null ? true : stored !== 'false';
  } catch {
    return true;
  }
}

export function useEditorShellUiState(
  initialTopBarMode: TopBarMode,
  onPartTabChange: (tab: PartTab) => void,
  history?: GlobalHistoryController
) {
  const fallbackHistory = useGlobalHistory();
  const globalHistory = history ?? fallbackHistory;

  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [insertSettingsOpen, setInsertSettingsOpen] = useState(false);
  const [weaponAnimationOpen, setWeaponAnimationOpen] = useState(false);
  const [bodyAnimationLabel, setBodyAnimationLabel] = useState(DEFAULT_ACTOR_BODY_ANIMATION_LABEL);
  const [bodyAnimationPlaying, setBodyAnimationPlaying] = useState(false);
  const [bodyAnimationRestartKey, setBodyAnimationRestartKey] = useState(0);
  const [playbackToolVisible, setPlaybackToolVisible] = useState(readPlaybackToolVisiblePreference);
  const [facingQuarterTurns, setFacingQuarterTurns] = useState(0);
  const [topBarMode, setTopBarMode] = useState<TopBarMode>(initialTopBarMode);
  const [brushFillActive, setBrushFillActiveState] = useState(false);
  const [brushFillBrushSize, setBrushFillBrushSize] = useState(18);
  const [brushFillMask, setBrushFillMask] = useState<BrushFillMask>({ points: [] });
  const [pinOutlineMode, setPinOutlineModeState] = useState<PinOutlineInteractionMode>('off');
  const [pinOutlineDraft, setPinOutlineDraftState] = useState<PinOutlineDraft>(EMPTY_PIN_OUTLINE_DRAFT);
  const pinOutlineDraftRef = useRef<PinOutlineDraft>(pinOutlineDraft);
  const [pinOutlineLastGroupId, setPinOutlineLastGroupId] = useState<string | null>(null);
  const [blackAreaFillMode, setBlackAreaFillModeState] = useState<PinOutlineInteractionMode>('off');
  const [blackAreaFillDraft, setBlackAreaFillDraftState] = useState<BlackAreaFillDraft>(EMPTY_BLACK_AREA_FILL_DRAFT);
  const blackAreaFillDraftRef = useRef<BlackAreaFillDraft>(blackAreaFillDraft);
  const [blackAreaFillLastGroupId, setBlackAreaFillLastGroupId] = useState<string | null>(null);
  const [blackAreaFillPreview, setBlackAreaFillPreview] = useState<BlackAreaFillStagePreview | null>(null);
  const [headGlowAlwaysOn, setHeadGlowAlwaysOn] = useState(false);

  const applyPinOutlineDraft = useCallback((nextDraft: PinOutlineDraft) => {
    pinOutlineDraftRef.current = nextDraft;
    setPinOutlineDraftState(nextDraft);
  }, []);

  const applyBlackAreaFillDraft = useCallback((nextDraft: BlackAreaFillDraft) => {
    blackAreaFillDraftRef.current = nextDraft;
    setBlackAreaFillDraftState(nextDraft);
  }, []);

  const setBrushFillActive = useCallback((active: boolean) => {
    setBrushFillActiveState(active);
    if (active) {
      setPinOutlineModeState('off');
      setBlackAreaFillModeState('off');
    }
  }, []);

  const setPinOutlineMode = useCallback((mode: PinOutlineInteractionMode) => {
    setPinOutlineModeState(mode);
    if (mode !== 'off') {
      setBrushFillActiveState(false);
      setBlackAreaFillModeState('off');
    }
  }, []);

  const setBlackAreaFillMode = useCallback((mode: PinOutlineInteractionMode) => {
    setBlackAreaFillModeState(mode);
    if (mode !== 'off') {
      setBrushFillActiveState(false);
      setPinOutlineModeState('off');
    } else {
      setBlackAreaFillPreview(null);
    }
  }, []);

  const setPinOutlineDraft = useCallback(
    (nextDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
      const previous = pinOutlineDraftRef.current;
      const shouldRecord = options?.recordHistory !== false && !samePinGeometry(previous, nextDraft);
      if (shouldRecord) {
        globalHistory.push({
          domain: 'pin-outline',
          before: previous,
          after: nextDraft
        });
      }
      applyPinOutlineDraft(nextDraft);
    },
    [applyPinOutlineDraft, globalHistory]
  );

  const deleteSelectedPin = useCallback(() => {
    const draft = pinOutlineDraftRef.current;
    const targetId = draft.selectedPinId ?? draft.pins[draft.pins.length - 1]?.id;
    if (!targetId) return;
    const pins = draft.pins.filter((pin) => pin.id !== targetId);
    const edgesByPinId = { ...draft.edgesByPinId };
    delete edgesByPinId[targetId];
    const nextDraft: PinOutlineDraft = {
      pins,
      edgesByPinId,
      selectedPinId: pins[pins.length - 1]?.id ?? null,
      selectedEdgePinId: draft.selectedEdgePinId === targetId ? (pins[0]?.id ?? null) : draft.selectedEdgePinId
    };
    globalHistory.push({
      domain: 'pin-outline',
      before: draft,
      after: nextDraft
    });
    applyPinOutlineDraft(nextDraft);
  }, [applyPinOutlineDraft, globalHistory]);

  const clearPinOutlineDraft = useCallback(() => {
    const previous = pinOutlineDraftRef.current;
    if (previous.pins.length > 0) {
      globalHistory.push({
        domain: 'pin-outline',
        before: previous,
        after: EMPTY_PIN_OUTLINE_DRAFT
      });
      applyPinOutlineDraft(EMPTY_PIN_OUTLINE_DRAFT);
    }
    setPinOutlineLastGroupId(null);
  }, [applyPinOutlineDraft, globalHistory]);

  const setBlackAreaFillDraft = useCallback(
    (nextDraft: BlackAreaFillDraft, options?: PinOutlineDraftChangeOptions) => {
      const previous = blackAreaFillDraftRef.current;
      const shouldRecord = options?.recordHistory !== false && !sameBlackAreaFillGeometry(previous, nextDraft);
      if (shouldRecord) {
        globalHistory.push({
          domain: 'black-area-fill',
          before: previous,
          after: nextDraft
        });
      }
      applyBlackAreaFillDraft(nextDraft);
    },
    [applyBlackAreaFillDraft, globalHistory]
  );

  const setBlackAreaFillActiveZone = useCallback((zone: BlackAreaFillZone) => {
    const current = blackAreaFillDraftRef.current;
    if (current.activeZone === zone) return;
    applyBlackAreaFillDraft({ ...current, activeZone: zone });
  }, [applyBlackAreaFillDraft]);

  const updateBlackAreaFillActiveZoneDraft = useCallback(
    (nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
      const previous = blackAreaFillDraftRef.current;
      const zone = previous.activeZone;
      const nextDraft: BlackAreaFillDraft = zone === 'target'
        ? { ...previous, target: nextZoneDraft }
        : { ...previous, dump: nextZoneDraft };
      const shouldRecord = options?.recordHistory !== false && !sameBlackAreaFillGeometry(previous, nextDraft);
      if (shouldRecord) {
        globalHistory.push({
          domain: 'black-area-fill',
          before: previous,
          after: nextDraft
        });
      }
      applyBlackAreaFillDraft(nextDraft);
    },
    [applyBlackAreaFillDraft, globalHistory]
  );

  const deleteSelectedBlackAreaFillPin = useCallback(() => {
    const previous = blackAreaFillDraftRef.current;
    const zone = previous.activeZone;
    const draft = previous[zone];
    const targetId = draft.selectedPinId ?? draft.pins[draft.pins.length - 1]?.id;
    if (!targetId) return;
    const pins = draft.pins.filter((pin) => pin.id !== targetId);
    const edgesByPinId = { ...draft.edgesByPinId };
    delete edgesByPinId[targetId];
    const nextZoneDraft: PinOutlineDraft = {
      pins,
      edgesByPinId,
      selectedPinId: pins[pins.length - 1]?.id ?? null,
      selectedEdgePinId: draft.selectedEdgePinId === targetId ? (pins[0]?.id ?? null) : draft.selectedEdgePinId
    };
    const nextDraft: BlackAreaFillDraft = zone === 'target'
      ? { ...previous, target: nextZoneDraft }
      : { ...previous, dump: nextZoneDraft };
    globalHistory.push({
      domain: 'black-area-fill',
      before: previous,
      after: nextDraft
    });
    applyBlackAreaFillDraft(nextDraft);
  }, [applyBlackAreaFillDraft, globalHistory]);

  const clearBlackAreaFillZone = useCallback((zone: BlackAreaFillZone) => {
    const previous = blackAreaFillDraftRef.current;
    if (previous[zone].pins.length === 0) return;
    const nextDraft: BlackAreaFillDraft = zone === 'target'
      ? { ...previous, target: EMPTY_PIN_OUTLINE_DRAFT }
      : { ...previous, dump: EMPTY_PIN_OUTLINE_DRAFT };
    globalHistory.push({
      domain: 'black-area-fill',
      before: previous,
      after: nextDraft
    });
    applyBlackAreaFillDraft(nextDraft);
  }, [applyBlackAreaFillDraft, globalHistory]);

  const clearBlackAreaFillDraft = useCallback(() => {
    const previous = blackAreaFillDraftRef.current;
    if (previous.target.pins.length > 0 || previous.dump.pins.length > 0) {
      const nextDraft: BlackAreaFillDraft = {
        ...EMPTY_BLACK_AREA_FILL_DRAFT,
        activeZone: previous.activeZone
      };
      globalHistory.push({
        domain: 'black-area-fill',
        before: previous,
        after: nextDraft
      });
      applyBlackAreaFillDraft(nextDraft);
    }
    setBlackAreaFillLastGroupId(null);
  }, [applyBlackAreaFillDraft, globalHistory]);

  useEffect(() => {
    try {
      window.localStorage.setItem(PLAYBACK_TOOL_VISIBLE_STORAGE_KEY, String(playbackToolVisible));
    } catch {
      // The in-memory state remains usable when localStorage is unavailable.
    }
  }, [playbackToolVisible]);

  const handleTopBarChange = useCallback(
    (mode: TopBarMode) => {
      setTopBarMode(mode);
      if (mode !== 'extra') {
        setBrushFillActiveState(false);
        setPinOutlineModeState('off');
        setBlackAreaFillModeState('off');
      }
      if (mode !== 'colorBlock' && mode !== 'extra') {
        onPartTabChange(mode);
      }
    },
    [onPartTabChange]
  );

  const clearBrushFillMask = useCallback(() => setBrushFillMask({ points: [] }), []);
  const rotateFacing = useCallback(() => setFacingQuarterTurns((turns) => (turns + 1) % 4), []);
  const togglePlaybackToolVisible = useCallback(() => setPlaybackToolVisible((visible) => !visible), []);
  const toggleHeadGlowAlwaysOn = useCallback(() => setHeadGlowAlwaysOn((visible) => !visible), []);
  const restartBodyAnimation = useCallback(() => {
    setBodyAnimationRestartKey((key) => key + 1);
    setBodyAnimationPlaying(false);
  }, []);

  return useMemo(() => ({
    shortcutsOpen,
    setShortcutsOpen,
    insertSettingsOpen,
    setInsertSettingsOpen,
    weaponAnimationOpen,
    setWeaponAnimationOpen,
    bodyAnimationLabel,
    setBodyAnimationLabel,
    bodyAnimationPlaying,
    setBodyAnimationPlaying,
    bodyAnimationRestartKey,
    setBodyAnimationRestartKey,
    playbackToolVisible,
    togglePlaybackToolVisible,
    facingQuarterTurns,
    topBarMode,
    brushFillActive,
    setBrushFillActive,
    brushFillBrushSize,
    setBrushFillBrushSize,
    brushFillMask,
    setBrushFillMask,
    pinOutlineMode,
    setPinOutlineMode,
    pinOutlineDraft,
    setPinOutlineDraft,
    applyPinOutlineDraft,
    deleteSelectedPin,
    clearPinOutlineDraft,
    pinOutlineLastGroupId,
    setPinOutlineLastGroupId,
    blackAreaFillMode,
    setBlackAreaFillMode,
    blackAreaFillDraft,
    blackAreaFillActiveZoneDraft: blackAreaFillDraft[blackAreaFillDraft.activeZone],
    blackAreaFillInactiveZoneDraft: blackAreaFillDraft[blackAreaFillDraft.activeZone === 'target' ? 'dump' : 'target'],
    setBlackAreaFillDraft,
    applyBlackAreaFillDraft,
    setBlackAreaFillActiveZone,
    updateBlackAreaFillActiveZoneDraft,
    deleteSelectedBlackAreaFillPin,
    clearBlackAreaFillZone,
    clearBlackAreaFillDraft,
    blackAreaFillLastGroupId,
    setBlackAreaFillLastGroupId,
    blackAreaFillPreview,
    setBlackAreaFillPreview,
    headGlowAlwaysOn,
    toggleHeadGlowAlwaysOn,
    handleTopBarChange,
    clearBrushFillMask,
    rotateFacing,
    restartBodyAnimation
  }), [
    applyBlackAreaFillDraft,
    applyPinOutlineDraft,
    blackAreaFillDraft,
    blackAreaFillLastGroupId,
    blackAreaFillMode,
    blackAreaFillPreview,
    bodyAnimationLabel,
    bodyAnimationPlaying,
    bodyAnimationRestartKey,
    brushFillActive,
    brushFillBrushSize,
    brushFillMask,
    clearBlackAreaFillDraft,
    clearBlackAreaFillZone,
    clearBrushFillMask,
    clearPinOutlineDraft,
    deleteSelectedBlackAreaFillPin,
    deleteSelectedPin,
    facingQuarterTurns,
    handleTopBarChange,
    headGlowAlwaysOn,
    insertSettingsOpen,
    pinOutlineDraft,
    pinOutlineLastGroupId,
    pinOutlineMode,
    playbackToolVisible,
    restartBodyAnimation,
    rotateFacing,
    setBlackAreaFillActiveZone,
    setBlackAreaFillDraft,
    setBlackAreaFillMode,
    setBrushFillActive,
    setPinOutlineDraft,
    setPinOutlineMode,
    shortcutsOpen,
    toggleHeadGlowAlwaysOn,
    togglePlaybackToolVisible,
    topBarMode,
    updateBlackAreaFillActiveZoneDraft,
    weaponAnimationOpen
  ]);
}
