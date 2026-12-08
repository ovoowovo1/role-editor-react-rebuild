import { useCallback, useEffect, useMemo, useState } from 'react';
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

const PLAYBACK_TOOL_VISIBLE_STORAGE_KEY = 'role-editor:playback-tool-visible';
const PIN_OUTLINE_HISTORY_LIMIT = 100;

interface PinOutlineHistoryState {
  past: PinOutlineDraft[];
  present: PinOutlineDraft;
  future: PinOutlineDraft[];
  mutationVersion: number;
}

const INITIAL_PIN_HISTORY: PinOutlineHistoryState = {
  past: [],
  present: EMPTY_PIN_OUTLINE_DRAFT,
  future: [],
  mutationVersion: 0
};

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

interface BlackAreaFillHistoryState {
  past: BlackAreaFillDraft[];
  present: BlackAreaFillDraft;
  future: BlackAreaFillDraft[];
  mutationVersion: number;
}

const INITIAL_BLACK_AREA_FILL_HISTORY: BlackAreaFillHistoryState = {
  past: [],
  present: EMPTY_BLACK_AREA_FILL_DRAFT,
  future: [],
  mutationVersion: 0
};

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

export function useEditorShellUiState(initialTopBarMode: TopBarMode, onPartTabChange: (tab: PartTab) => void) {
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
  const [pinOutlineHistory, setPinOutlineHistory] = useState<PinOutlineHistoryState>(INITIAL_PIN_HISTORY);
  const [pinOutlineLastGroupId, setPinOutlineLastGroupId] = useState<string | null>(null);
  const [blackAreaFillMode, setBlackAreaFillModeState] = useState<PinOutlineInteractionMode>('off');
  const [blackAreaFillHistory, setBlackAreaFillHistory] = useState<BlackAreaFillHistoryState>(INITIAL_BLACK_AREA_FILL_HISTORY);
  const [blackAreaFillLastGroupId, setBlackAreaFillLastGroupId] = useState<string | null>(null);
  const [blackAreaFillPreview, setBlackAreaFillPreview] = useState<BlackAreaFillStagePreview | null>(null);
  const [headGlowAlwaysOn, setHeadGlowAlwaysOn] = useState(false);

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
      setPinOutlineHistory((current) => {
        const shouldRecord = options?.recordHistory !== false && !samePinGeometry(current.present, nextDraft);
        if (!shouldRecord) {
          return {
            ...current,
            present: nextDraft
          };
        }
        const past = [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT);
        return {
          past,
          present: nextDraft,
          future: [],
          mutationVersion: current.mutationVersion + 1
        };
      });
    },
    []
  );

  const undoPinOutline = useCallback(() => {
    setPinOutlineHistory((current) => {
      if (!current.past.length) return current;
      const previous = current.past[current.past.length - 1];
      return {
        ...current,
        past: current.past.slice(0, -1),
        present: previous,
        future: [current.present, ...current.future].slice(0, PIN_OUTLINE_HISTORY_LIMIT)
      };
    });
  }, []);

  const redoPinOutline = useCallback(() => {
    setPinOutlineHistory((current) => {
      if (!current.future.length) return current;
      const [next, ...rest] = current.future;
      return {
        ...current,
        past: [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT),
        present: next,
        future: rest
      };
    });
  }, []);

  const clearPinOutlineRedo = useCallback(() => {
    setPinOutlineHistory((current) => (current.future.length ? { ...current, future: [] } : current));
  }, []);

  const deleteSelectedPin = useCallback(() => {
    setPinOutlineHistory((current) => {
      const draft = current.present;
      const targetId = draft.selectedPinId ?? draft.pins[draft.pins.length - 1]?.id;
      if (!targetId) return current;
      const pins = draft.pins.filter((pin) => pin.id !== targetId);
      const edgesByPinId = { ...draft.edgesByPinId };
      delete edgesByPinId[targetId];
      const nextDraft: PinOutlineDraft = {
        pins,
        edgesByPinId,
        selectedPinId: pins[pins.length - 1]?.id ?? null,
        selectedEdgePinId: draft.selectedEdgePinId === targetId ? (pins[0]?.id ?? null) : draft.selectedEdgePinId
      };
      return {
        past: [...current.past, draft].slice(-PIN_OUTLINE_HISTORY_LIMIT),
        present: nextDraft,
        future: [],
        mutationVersion: current.mutationVersion + 1
      };
    });
  }, []);

  const clearPinOutlineDraft = useCallback(() => {
    setPinOutlineHistory((current) => {
      if (current.present.pins.length === 0) return current;
      return {
        past: [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT),
        present: EMPTY_PIN_OUTLINE_DRAFT,
        future: [],
        mutationVersion: current.mutationVersion + 1
      };
    });
    setPinOutlineLastGroupId(null);
  }, []);

  const setBlackAreaFillDraft = useCallback(
    (nextDraft: BlackAreaFillDraft, options?: PinOutlineDraftChangeOptions) => {
      setBlackAreaFillHistory((current) => {
        const shouldRecord = options?.recordHistory !== false && !sameBlackAreaFillGeometry(current.present, nextDraft);
        if (!shouldRecord) {
          return { ...current, present: nextDraft };
        }
        const past = [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT);
        return {
          past,
          present: nextDraft,
          future: [],
          mutationVersion: current.mutationVersion + 1
        };
      });
    },
    []
  );

  const setBlackAreaFillActiveZone = useCallback((zone: BlackAreaFillZone) => {
    setBlackAreaFillHistory((current) => (
      current.present.activeZone === zone
        ? current
        : { ...current, present: { ...current.present, activeZone: zone } }
    ));
  }, []);

  const updateBlackAreaFillActiveZoneDraft = useCallback(
    (nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
      setBlackAreaFillHistory((current) => {
        const zone = current.present.activeZone;
        const nextDraft: BlackAreaFillDraft = zone === 'target'
          ? { ...current.present, target: nextZoneDraft }
          : { ...current.present, dump: nextZoneDraft };
        const shouldRecord = options?.recordHistory !== false && !sameBlackAreaFillGeometry(current.present, nextDraft);
        if (!shouldRecord) {
          return { ...current, present: nextDraft };
        }
        return {
          past: [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT),
          present: nextDraft,
          future: [],
          mutationVersion: current.mutationVersion + 1
        };
      });
    },
    []
  );

  const undoBlackAreaFill = useCallback(() => {
    setBlackAreaFillHistory((current) => {
      if (!current.past.length) return current;
      const previous = current.past[current.past.length - 1];
      return {
        ...current,
        past: current.past.slice(0, -1),
        present: previous,
        future: [current.present, ...current.future].slice(0, PIN_OUTLINE_HISTORY_LIMIT)
      };
    });
  }, []);

  const redoBlackAreaFill = useCallback(() => {
    setBlackAreaFillHistory((current) => {
      if (!current.future.length) return current;
      const [next, ...rest] = current.future;
      return {
        ...current,
        past: [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT),
        present: next,
        future: rest
      };
    });
  }, []);

  const clearBlackAreaFillRedo = useCallback(() => {
    setBlackAreaFillHistory((current) => (current.future.length ? { ...current, future: [] } : current));
  }, []);

  const deleteSelectedBlackAreaFillPin = useCallback(() => {
    setBlackAreaFillHistory((current) => {
      const zone = current.present.activeZone;
      const draft = current.present[zone];
      const targetId = draft.selectedPinId ?? draft.pins[draft.pins.length - 1]?.id;
      if (!targetId) return current;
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
        ? { ...current.present, target: nextZoneDraft }
        : { ...current.present, dump: nextZoneDraft };
      return {
        past: [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT),
        present: nextDraft,
        future: [],
        mutationVersion: current.mutationVersion + 1
      };
    });
  }, []);

  const clearBlackAreaFillZone = useCallback((zone: BlackAreaFillZone) => {
    setBlackAreaFillHistory((current) => {
      if (current.present[zone].pins.length === 0) return current;
      const nextDraft: BlackAreaFillDraft = zone === 'target'
        ? { ...current.present, target: EMPTY_PIN_OUTLINE_DRAFT }
        : { ...current.present, dump: EMPTY_PIN_OUTLINE_DRAFT };
      return {
        past: [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT),
        present: nextDraft,
        future: [],
        mutationVersion: current.mutationVersion + 1
      };
    });
  }, []);

  const clearBlackAreaFillDraft = useCallback(() => {
    setBlackAreaFillHistory((current) => {
      if (current.present.target.pins.length === 0 && current.present.dump.pins.length === 0) return current;
      return {
        past: [...current.past, current.present].slice(-PIN_OUTLINE_HISTORY_LIMIT),
        present: { ...EMPTY_BLACK_AREA_FILL_DRAFT, activeZone: current.present.activeZone },
        future: [],
        mutationVersion: current.mutationVersion + 1
      };
    });
    setBlackAreaFillLastGroupId(null);
  }, []);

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
    pinOutlineDraft: pinOutlineHistory.present,
    setPinOutlineDraft,
    deleteSelectedPin,
    clearPinOutlineDraft,
    canUndoPinOutline: pinOutlineHistory.past.length > 0,
    canRedoPinOutline: pinOutlineHistory.future.length > 0,
    undoPinOutline,
    redoPinOutline,
    clearPinOutlineRedo,
    pinOutlineMutationVersion: pinOutlineHistory.mutationVersion,
    pinOutlineLastGroupId,
    setPinOutlineLastGroupId,
    blackAreaFillMode,
    setBlackAreaFillMode,
    blackAreaFillDraft: blackAreaFillHistory.present,
    blackAreaFillActiveZoneDraft: blackAreaFillHistory.present[blackAreaFillHistory.present.activeZone],
    blackAreaFillInactiveZoneDraft: blackAreaFillHistory.present[blackAreaFillHistory.present.activeZone === 'target' ? 'dump' : 'target'],
    setBlackAreaFillDraft,
    setBlackAreaFillActiveZone,
    updateBlackAreaFillActiveZoneDraft,
    deleteSelectedBlackAreaFillPin,
    clearBlackAreaFillZone,
    clearBlackAreaFillDraft,
    canUndoBlackAreaFill: blackAreaFillHistory.past.length > 0,
    canRedoBlackAreaFill: blackAreaFillHistory.future.length > 0,
    undoBlackAreaFill,
    redoBlackAreaFill,
    clearBlackAreaFillRedo,
    blackAreaFillMutationVersion: blackAreaFillHistory.mutationVersion,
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
    blackAreaFillHistory,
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
    clearBlackAreaFillRedo,
    clearBlackAreaFillZone,
    clearBrushFillMask,
    clearPinOutlineDraft,
    clearPinOutlineRedo,
    deleteSelectedBlackAreaFillPin,
    deleteSelectedPin,
    facingQuarterTurns,
    handleTopBarChange,
    headGlowAlwaysOn,
    insertSettingsOpen,
    pinOutlineHistory,
    pinOutlineLastGroupId,
    pinOutlineMode,
    playbackToolVisible,
    redoBlackAreaFill,
    redoPinOutline,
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
    undoBlackAreaFill,
    undoPinOutline,
    updateBlackAreaFillActiveZoneDraft,
    weaponAnimationOpen
  ]);
}
