import { useCallback, useMemo, useState } from 'react';
import type { BrushFillMask } from '../../lib/conversion/brushFillToDeco';
import type { PinOutlineInteractionMode } from '../../types/pinOutline';
import type { PartTab } from '../../types/role';
import type { TopBarMode } from '../../constants/tabs';
import { useGlobalHistory, type GlobalHistoryController } from '../../hooks/useGlobalHistory';
import { usePlaybackUiState } from './usePlaybackUiState';
import { useBlackAreaFillDraftState, usePinOutlineDraftState } from './useShellDraftStates';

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
  const playback = usePlaybackUiState();
  const pinDraftState = usePinOutlineDraftState(globalHistory);
  const blackAreaFillState = useBlackAreaFillDraftState(globalHistory);

  const [topBarMode, setTopBarMode] = useState<TopBarMode>(initialTopBarMode);
  const [brushFillActive, setBrushFillActiveState] = useState(false);
  const [brushFillBrushSize, setBrushFillBrushSize] = useState(18);
  const [brushFillMask, setBrushFillMask] = useState<BrushFillMask>({ points: [] });
  const [pinOutlineMode, setPinOutlineModeState] = useState<PinOutlineInteractionMode>('off');
  const [blackAreaFillMode, setBlackAreaFillModeState] = useState<PinOutlineInteractionMode>('off');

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

  const setBlackAreaFillMode = useCallback(
    (mode: PinOutlineInteractionMode) => {
      setBlackAreaFillModeState(mode);
      if (mode !== 'off') {
        setBrushFillActiveState(false);
        setPinOutlineModeState('off');
      } else {
        blackAreaFillState.setBlackAreaFillPreview(null);
      }
    },
    [blackAreaFillState.setBlackAreaFillPreview]
  );

  const handleTopBarChange = useCallback(
    (mode: TopBarMode) => {
      setTopBarMode(mode);
      if (mode !== 'extra') {
        setBrushFillActiveState(false);
        setPinOutlineModeState('off');
        setBlackAreaFillMode('off');
      }
      if (mode !== 'colorBlock' && mode !== 'extra') {
        onPartTabChange(mode);
      }
    },
    [onPartTabChange, setBlackAreaFillMode]
  );

  const clearBrushFillMask = useCallback(() => setBrushFillMask({ points: [] }), []);

  return useMemo(
    () => ({
      shortcutsOpen,
      setShortcutsOpen,
      insertSettingsOpen,
      setInsertSettingsOpen,
      weaponAnimationOpen,
      setWeaponAnimationOpen,
      ...playback,
      ...pinDraftState,
      ...blackAreaFillState,
      topBarMode,
      brushFillActive,
      setBrushFillActive,
      brushFillBrushSize,
      setBrushFillBrushSize,
      brushFillMask,
      setBrushFillMask,
      pinOutlineMode,
      setPinOutlineMode,
      blackAreaFillMode,
      setBlackAreaFillMode,
      handleTopBarChange,
      clearBrushFillMask
    }),
    [
      blackAreaFillMode,
      blackAreaFillState,
      brushFillActive,
      brushFillBrushSize,
      brushFillMask,
      clearBrushFillMask,
      handleTopBarChange,
      insertSettingsOpen,
      pinDraftState,
      pinOutlineMode,
      playback,
      setBlackAreaFillMode,
      setBrushFillActive,
      setPinOutlineMode,
      shortcutsOpen,
      topBarMode,
      weaponAnimationOpen
    ]
  );
}
