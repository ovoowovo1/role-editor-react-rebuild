import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { DEFAULT_POSITION_RANGE } from '../constants/editor';
import { createReferenceImageStore } from '../store/referenceImageStore';
import { type GlobalHistoryController, useGlobalHistory } from './useGlobalHistory';

interface UseReferenceImageLayersOptions {
  positionRange?: number;
  history?: GlobalHistoryController;
}

export function useReferenceImageLayers({ positionRange = DEFAULT_POSITION_RANGE, history }: UseReferenceImageLayersOptions = {}) {
  const fallbackHistory = useGlobalHistory();
  const globalHistory = history ?? fallbackHistory;
  const positionRangeRef = useRef(positionRange);
  positionRangeRef.current = positionRange;
  const historyRef = useRef(globalHistory);
  historyRef.current = globalHistory;

  const [store] = useState(() =>
    createReferenceImageStore(
      () => positionRangeRef.current,
      () => historyRef.current
    )
  );
  const state = useStore(store);

  const committedPrunedGenerationRef = useRef(globalHistory.prunedGeneration);
  const committedClearGenerationRef = useRef(state.clearGeneration);

  useEffect(() => {
    const wasCleared = committedClearGenerationRef.current !== state.clearGeneration;
    const prunedChanged = committedPrunedGenerationRef.current !== globalHistory.prunedGeneration;
    committedClearGenerationRef.current = state.clearGeneration;
    committedPrunedGenerationRef.current = globalHistory.prunedGeneration;
    if (!wasCleared && !prunedChanged && !state.submittedUrls.length) return;

    const reachable = globalHistory.collectReachableReferenceImageUrls();
    for (const image of state.images) reachable.add(image.src);
    for (const image of state.getTransientImages()) reachable.add(image.src);

    const committedSubmissions = new Set(state.submittedUrls);
    state.urlOwner.collect(reachable, wasCleared ? state.clearGeneration : undefined, committedSubmissions);
    state.consumeSubmittedUrls(committedSubmissions);
  }, [globalHistory, state]);

  useEffect(() => {
    state.urlOwner.activate();
    return () => state.urlOwner.deactivate();
  }, [state.urlOwner]);

  return state;
}
