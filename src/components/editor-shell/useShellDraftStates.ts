import { useCallback, useMemo, useRef, useState } from 'react';
import {
  EMPTY_BLACK_AREA_FILL_DRAFT,
  getActiveDumpIndex,
  getDumpDrafts,
  withDumpDrafts,
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview,
  type BlackAreaFillZone
} from '../../types/blackAreaFill';
import { EMPTY_PIN_OUTLINE_DRAFT, type PinOutlineDraft, type PinOutlineDraftChangeOptions } from '../../types/pinOutline';
import type { GlobalHistoryController } from '../../hooks/useGlobalHistory';
import { removeSelectedPinFromDraft, sameBlackAreaFillGeometry, samePinGeometry, updateActiveZoneDraft } from './pinDraftGeometry';

export function usePinOutlineDraftState(globalHistory: GlobalHistoryController) {
  const [pinOutlineDraft, setPinOutlineDraftState] = useState<PinOutlineDraft>(EMPTY_PIN_OUTLINE_DRAFT);
  const pinOutlineDraftRef = useRef<PinOutlineDraft>(pinOutlineDraft);
  const [pinOutlineLastGroupId, setPinOutlineLastGroupId] = useState<string | null>(null);

  const applyPinOutlineDraft = useCallback((nextDraft: PinOutlineDraft) => {
    pinOutlineDraftRef.current = nextDraft;
    setPinOutlineDraftState(nextDraft);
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
    const nextDraft = removeSelectedPinFromDraft(draft);
    if (!nextDraft) return;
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

  return useMemo(
    () => ({
      pinOutlineDraft,
      setPinOutlineDraft,
      applyPinOutlineDraft,
      deleteSelectedPin,
      clearPinOutlineDraft,
      pinOutlineLastGroupId,
      setPinOutlineLastGroupId
    }),
    [applyPinOutlineDraft, clearPinOutlineDraft, deleteSelectedPin, pinOutlineDraft, pinOutlineLastGroupId, setPinOutlineDraft]
  );
}

export function useBlackAreaFillDraftState(globalHistory: GlobalHistoryController) {
  const [blackAreaFillDraft, setBlackAreaFillDraftState] = useState<BlackAreaFillDraft>(EMPTY_BLACK_AREA_FILL_DRAFT);
  const blackAreaFillDraftRef = useRef<BlackAreaFillDraft>(blackAreaFillDraft);
  const [blackAreaFillLastGroupId, setBlackAreaFillLastGroupId] = useState<string | null>(null);
  const [blackAreaFillPreview, setBlackAreaFillPreview] = useState<BlackAreaFillStagePreview | null>(null);

  const applyBlackAreaFillDraft = useCallback((nextDraft: BlackAreaFillDraft) => {
    blackAreaFillDraftRef.current = nextDraft;
    setBlackAreaFillDraftState(nextDraft);
  }, []);

  const commitDraft = useCallback(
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

  const setBlackAreaFillActiveZone = useCallback(
    (zone: BlackAreaFillZone) => {
      const current = blackAreaFillDraftRef.current;
      if (current.activeZone === zone) return;
      applyBlackAreaFillDraft({ ...current, activeZone: zone });
    },
    [applyBlackAreaFillDraft]
  );

  const updateBlackAreaFillActiveZoneDraft = useCallback(
    (nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
      commitDraft(updateActiveZoneDraft(blackAreaFillDraftRef.current, nextZoneDraft), options);
    },
    [commitDraft]
  );

  const deleteSelectedBlackAreaFillPin = useCallback(() => {
    const draft = blackAreaFillDraftRef.current;
    const active = draft.activeZone === 'target' ? draft.target : getDumpDrafts(draft)[getActiveDumpIndex(draft)];
    const next = removeSelectedPinFromDraft(active);
    if (next) commitDraft(updateActiveZoneDraft(draft, next));
  }, [commitDraft]);

  const clearBlackAreaFillZone = useCallback(
    (zone: BlackAreaFillZone) => {
      const draft = blackAreaFillDraftRef.current;
      const active = zone === 'target' ? draft.target : getDumpDrafts(draft)[getActiveDumpIndex(draft)];
      if (active.pins.length) commitDraft(updateActiveZoneDraft(draft, EMPTY_PIN_OUTLINE_DRAFT, zone));
    },
    [commitDraft]
  );

  const addBlackAreaFillDumpZone = useCallback(() => {
    const previous = blackAreaFillDraftRef.current;
    const dumps = [...getDumpDrafts(previous), EMPTY_PIN_OUTLINE_DRAFT];
    const nextDraft = withDumpDrafts({ ...previous, activeZone: 'dump' }, dumps, dumps.length - 1);
    commitDraft(nextDraft);
  }, [commitDraft]);

  const selectBlackAreaFillDumpZone = useCallback(
    (index: number) => {
      const current = blackAreaFillDraftRef.current;
      const dumps = getDumpDrafts(current);
      const safeIndex = Math.max(0, Math.min(index, dumps.length - 1));
      if (current.activeZone === 'dump' && getActiveDumpIndex(current) === safeIndex) return;
      applyBlackAreaFillDraft(withDumpDrafts({ ...current, activeZone: 'dump' }, dumps, safeIndex));
    },
    [applyBlackAreaFillDraft]
  );

  const removeBlackAreaFillDumpZone = useCallback(
    (index: number) => {
      const previous = blackAreaFillDraftRef.current;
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
      commitDraft(nextDraft);
    },
    [commitDraft]
  );

  const clearBlackAreaFillDraft = useCallback(() => {
    const previous = blackAreaFillDraftRef.current;
    const hasAnyDumpPins = getDumpDrafts(previous).some(d => d.pins.length > 0);
    if (previous.target.pins.length > 0 || hasAnyDumpPins) {
      const nextDraft: BlackAreaFillDraft = {
        ...EMPTY_BLACK_AREA_FILL_DRAFT,
        activeZone: previous.activeZone
      };
      commitDraft(nextDraft);
    }
    setBlackAreaFillLastGroupId(null);
  }, [commitDraft]);

  const activeDumpIdx = getActiveDumpIndex(blackAreaFillDraft);
  const dumpDrafts = getDumpDrafts(blackAreaFillDraft);
  const activeDumpDraft = dumpDrafts[activeDumpIdx];

  return useMemo(
    () => ({
      blackAreaFillDraft,
      blackAreaFillActiveZoneDraft: blackAreaFillDraft.activeZone === 'target' ? blackAreaFillDraft.target : activeDumpDraft,
      setBlackAreaFillDraft: commitDraft,
      applyBlackAreaFillDraft,
      setBlackAreaFillActiveZone,
      updateBlackAreaFillActiveZoneDraft,
      deleteSelectedBlackAreaFillPin,
      clearBlackAreaFillZone,
      addBlackAreaFillDumpZone,
      selectBlackAreaFillDumpZone,
      removeBlackAreaFillDumpZone,
      clearBlackAreaFillDraft,
      blackAreaFillLastGroupId,
      setBlackAreaFillLastGroupId,
      blackAreaFillPreview,
      setBlackAreaFillPreview
    }),
    [
      activeDumpDraft,
      addBlackAreaFillDumpZone,
      applyBlackAreaFillDraft,
      blackAreaFillDraft,
      blackAreaFillLastGroupId,
      blackAreaFillPreview,
      clearBlackAreaFillDraft,
      clearBlackAreaFillZone,
      deleteSelectedBlackAreaFillPin,
      removeBlackAreaFillDumpZone,
      selectBlackAreaFillDumpZone,
      setBlackAreaFillActiveZone,
      commitDraft,
      updateBlackAreaFillActiveZoneDraft
    ]
  );
}
