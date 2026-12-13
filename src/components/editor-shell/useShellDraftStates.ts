import { useCallback, useRef, useState } from 'react';
import {
  EMPTY_BLACK_AREA_FILL_DRAFT,
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview,
  type BlackAreaFillZone
} from '../../types/blackAreaFill';
import {
  EMPTY_PIN_OUTLINE_DRAFT,
  type PinOutlineDraft,
  type PinOutlineDraftChangeOptions
} from '../../types/pinOutline';
import type { GlobalHistoryController } from '../../hooks/useGlobalHistory';
import {
  removeSelectedPinFromDraft,
  sameBlackAreaFillGeometry,
  samePinGeometry
} from './pinDraftGeometry';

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

  return {
    pinOutlineDraft,
    setPinOutlineDraft,
    applyPinOutlineDraft,
    deleteSelectedPin,
    clearPinOutlineDraft,
    pinOutlineLastGroupId,
    setPinOutlineLastGroupId
  };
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
    const nextZoneDraft = removeSelectedPinFromDraft(previous[zone]);
    if (!nextZoneDraft) return;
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

  const clearBlackAreaFillZone = useCallback(
    (zone: BlackAreaFillZone) => {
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
    },
    [applyBlackAreaFillDraft, globalHistory]
  );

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

  return {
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
    setBlackAreaFillPreview
  };
}
