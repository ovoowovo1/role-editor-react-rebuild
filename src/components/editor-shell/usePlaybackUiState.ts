import { useCallback, useEffect, useMemo, useState } from 'react';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL } from '../../lib/runtime/actorBodyAnimation';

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

export function usePlaybackUiState() {
  const [bodyAnimationLabel, setBodyAnimationLabel] = useState(DEFAULT_ACTOR_BODY_ANIMATION_LABEL);
  const [bodyAnimationPlaying, setBodyAnimationPlaying] = useState(false);
  const [bodyAnimationRestartKey, setBodyAnimationRestartKey] = useState(0);
  const [playbackToolVisible, setPlaybackToolVisible] = useState(readPlaybackToolVisiblePreference);
  const [facingQuarterTurns, setFacingQuarterTurns] = useState(0);
  const [headGlowAlwaysOn, setHeadGlowAlwaysOn] = useState(false);
  const [stageDecoClickSelect, setStageDecoClickSelect] = useState(true);

  useEffect(() => {
    try {
      window.localStorage.setItem(PLAYBACK_TOOL_VISIBLE_STORAGE_KEY, String(playbackToolVisible));
    } catch {
      // The in-memory state remains usable when localStorage is unavailable.
    }
  }, [playbackToolVisible]);

  const rotateFacing = useCallback(() => setFacingQuarterTurns(turns => (turns + 1) % 4), []);
  const togglePlaybackToolVisible = useCallback(() => setPlaybackToolVisible(visible => !visible), []);
  const toggleHeadGlowAlwaysOn = useCallback(() => setHeadGlowAlwaysOn(visible => !visible), []);
  const toggleStageDecoClickSelect = useCallback(() => setStageDecoClickSelect(enabled => !enabled), []);
  const restartBodyAnimation = useCallback(() => {
    setBodyAnimationRestartKey(key => key + 1);
    setBodyAnimationPlaying(false);
  }, []);

  return useMemo(
    () => ({
      bodyAnimationLabel,
      setBodyAnimationLabel,
      bodyAnimationPlaying,
      setBodyAnimationPlaying,
      bodyAnimationRestartKey,
      setBodyAnimationRestartKey,
      playbackToolVisible,
      togglePlaybackToolVisible,
      facingQuarterTurns,
      rotateFacing,
      headGlowAlwaysOn,
      toggleHeadGlowAlwaysOn,
      stageDecoClickSelect,
      toggleStageDecoClickSelect,
      restartBodyAnimation
    }),
    [
      bodyAnimationLabel,
      bodyAnimationPlaying,
      bodyAnimationRestartKey,
      facingQuarterTurns,
      headGlowAlwaysOn,
      playbackToolVisible,
      restartBodyAnimation,
      rotateFacing,
      stageDecoClickSelect,
      toggleHeadGlowAlwaysOn,
      togglePlaybackToolVisible,
      toggleStageDecoClickSelect
    ]
  );
}
