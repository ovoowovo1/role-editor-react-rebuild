import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCommittedRef } from '../../hooks/useCommittedRef';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { t } from '../../i18n';
import { normalizeCampCode } from '../../mock/options';
import type { InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import { decorationsBelow } from '../../lib/conversion/black-fill-v2/backdrop';
import type { BlackFillV2Progress, BlackFillV2Result } from '../../lib/conversion/black-fill-v2/types';
import { loadDecorationsAtlasRgba } from '../../lib/conversion/decorationRaster';
import { validateDumpsInsideTarget } from '../../lib/conversion/blackAreaFillGeometry';
import {
  buildBlackAreaFillDiagnostics,
  stringifyDiagnostics,
  type DiagnosticGrid
} from '../../lib/conversion/blackAreaFillDiagnostics';
import { startBlackFillV2, type FillSession } from '../../lib/conversion/blackAreaFillWorkerClient';
import {
  DEFAULT_BLACK_AREA_FILL_OPTIONS,
  getActiveDumpIndex,
  getDumpDrafts,
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview
} from '../../types/blackAreaFill';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import { canReplaceExistingGroup } from './PinDraftControls';

export interface BlackAreaFillResumeSnapshot {
  signature: string;
  decorations: DecorationLayer[];
  groupId: string | null;
  coveredRatio: number;
}

export interface UseBlackAreaFillSessionOptions {
  decoOptions: PartOption[];
  role: RoleDocument;
  insertDraftSettings: InsertDraftSettings;
  draft: BlackAreaFillDraft;
  blackGroupId: string | null;
  onLastGroupIdChange(groupId: string | null): void;
  onPreviewChange?(preview: BlackAreaFillStagePreview | null): void;
  onReplaceGroupBatch(
    replaceGroupId: string | null,
    decorations: DecorationLayer[],
    groupName: string
  ): { count: number; groupId: string | null };
  onStatus(message: string): void;
}

export function useBlackAreaFillSession({
  decoOptions,
  role,
  insertDraftSettings,
  draft,
  blackGroupId,
  onLastGroupIdChange,
  onPreviewChange,
  onReplaceGroupBatch,
  onStatus
}: UseBlackAreaFillSessionOptions) {
  const camp = normalizeCampCode(role.camp);
  const [useWhite, setUseWhite] = useState(false);
  const whiteCamp: 'third' | 'royal' | undefined =
    useWhite && (camp === 'third' || camp === 'royal') ? camp : undefined;
  const [whiteGroupId, setWhiteGroupId] = useState<string | null>(null);
  const lastGroupId = whiteCamp ? whiteGroupId : blackGroupId;

  const [blackThreshold, setBlackThreshold] = useState(DEFAULT_BLACK_AREA_FILL_OPTIONS.blackThreshold);
  const [targetCoveragePercent, setTargetCoveragePercent] = useState(100);
  const [minDecoScale, setMinDecoScale] = useState(0.05);
  const [maxLeakPercent, setMaxLeakPercent] = useState(0.02);
  const [stallCompactMinutes, setStallCompactMinutes] = useState(5);
  const [compactMaxDropPercent, setCompactMaxDropPercent] = useState(0);
  const [minLayerGainCells, setMinLayerGainCells] = useState(256);
  const [paused, setPaused] = useState(false);
  const [sessionMode, setSessionMode] = useState<'coverage' | 'compact'>('coverage');
  const [resumeSnapshot, setResumeSnapshot] = useState<BlackAreaFillResumeSnapshot | null>(null);
  const [preferredLayerCount, setPreferredLayerCount] = useState(DEFAULT_BLACK_AREA_FILL_OPTIONS.preferredLayerCount);
  const [unlimitedBudget, setUnlimitedBudget] = useState(true);
  const [syncStagePreview, setSyncStagePreview] = useState(true);
  const [concentrateCyan, setConcentrateCyan] = useState(true);
  const [whiteLimit, setWhiteLimit] = useState('500');
  const [whiteUnlimited, setWhiteUnlimited] = useState(false);
  const whiteCap = whiteUnlimited ? undefined : Number(whiteLimit);
  const validWhiteCap = whiteCap === undefined || (Number.isSafeInteger(whiteCap) && whiteCap >= 1);
  const [strictLimit, setStrictLimit] = useState(true);
  const requestedLayers = whiteCamp ? whiteCap ?? Infinity : unlimitedBudget ? Infinity : preferredLayerCount;
  const [gapPatchRounds, setGapPatchRounds] = useState(6);
  const [gapPatchSamples, setGapPatchSamples] = useState(120);
  const [gapPatchMaterials, setGapPatchMaterials] = useState(10);
  const [beamWidth, setBeamWidth] = useState(4);
  const [beamCandidates, setBeamCandidates] = useState(4);
  const [refineResolution, setRefineResolution] = useState(180);
  const [groupName, setGroupName] = useState(() => t('extra.blackAreaFill.defaultGroupName'));
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<BlackFillV2Progress | null>(null);
  const [lastResult, setLastResult] = useState<BlackFillV2Result | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lastDiagnosticRef = useRef<DiagnosticGrid | null>(null);
  const lastBestRef = useRef<BlackFillV2Result | null>(null);
  const session = useRef<FillSession | null>(null);
  const generation = useRef(0);
  const generationRole = useRef<RoleDocument | null>(null);
  const replaceExistingRef = useRef(false);
  const onPreviewChangeRef = useCommittedRef(onPreviewChange);
  const lastPrecision = useRef<BlackFillV2Progress['precision']>(undefined);

  const activeDecorations = progress?.best?.decorations;
  const activeBestCount = activeDecorations?.length ?? 0;

  useEffect(() => () => {
    generation.current++;
    generationRole.current = null;
    session.current?.cancel();
    session.current = null;
    onPreviewChangeRef.current?.(null);
  }, []);

  useEffect(() => {
    onPreviewChangeRef.current?.(
      running && generationRole.current === role && syncStagePreview && activeDecorations?.length
        ? {
            decorations: activeDecorations,
            hideGroupId: replaceExistingRef.current ? lastGroupId : null
          }
        : null
    );
  }, [activeDecorations, lastGroupId, role, running, syncStagePreview]);

  const dumpDrafts = useMemo(() => getDumpDrafts(draft), [draft]);
  const activeDumpIndex = getActiveDumpIndex(draft);
  const containment = useMemo(
    () => validateDumpsInsideTarget(draft.target, dumpDrafts),
    [draft.target, dumpDrafts]
  );

  const canGenerate = Boolean(
    !running &&
    decoOptions.length > 0 &&
    (!whiteCamp || validWhiteCap) &&
    containment.isContained
  );
  const canReplaceExisting = canReplaceExistingGroup(lastGroupId, role);

  const draftSignature = useMemo(() => JSON.stringify({
    whiteCamp: whiteCamp ?? 'black',
    blackThreshold,
    target: draft.target.pins.map((p) => [p.x, p.y]),
    dumps: dumpDrafts.map((d) => d.pins.map((p) => [p.x, p.y]))
  }), [whiteCamp, blackThreshold, draft.target.pins, dumpDrafts]);

  const canResumeApplied = Boolean(
    !running &&
    canGenerate &&
    resumeSnapshot &&
    resumeSnapshot.decorations.length > 0 &&
    resumeSnapshot.signature === draftSignature
  );

  const finish = useCallback(() => {
    generation.current++;
    generationRole.current = null;
    session.current?.cancel();
    session.current = null;
    setRunning(false);
    setPaused(false);
    setSessionMode('coverage');
    setProgress(null);
    onPreviewChangeRef.current?.(null);
  }, []);

  const discardStalePreview = useCallback(() => {
    if (generationRole.current === null || generationRole.current === role) return false;
    finish();
    setError(t('status.blackAreaFillSourceChanged'));
    return true;
  }, [finish, role]);

  useEffect(() => {
    discardStalePreview();
  }, [discardStalePreview]);

  const fail = (message: string | null) => {
    finish();
    const text = message
      ? t(whiteCamp ? 'extra.whiteFill.failed' : 'status.blackAreaFillFailed', { message })
      : t(
          whiteCamp === 'third' && concentrateCyan
            ? 'extra.whiteFill.noPocketFit'
            : whiteCamp
              ? 'extra.whiteFill.empty'
              : 'status.blackAreaFillEmpty'
        );
    setError(text);
    onStatus(text);
  };

  const handleCopyDiagnostics = async () => {
    try {
      const data = buildBlackAreaFillDiagnostics({
        draft,
        whiteCamp,
        options: {
          blackThreshold,
          targetCoveragePercent,
          minDecoScale,
          maxLeakPercent,
          stallCompactMinutes,
          compactMaxDropPercent,
          minLayerGainCells,
          precision: progress?.precision ?? lastPrecision.current,
          preferredLayerCount: Number.isFinite(requestedLayers) ? requestedLayers : 'infinity',
          unlimitedBudget: whiteCamp ? whiteCap === undefined : unlimitedBudget,
          strictLimit: !whiteCamp && !unlimitedBudget ? strictLimit : null,
          whiteLimit: whiteCamp ? whiteCap ?? 'infinity' : null,
          concentrateCyan: whiteCamp === 'third' ? concentrateCyan : null,
          ...(whiteCamp
            ? {}
            : {
                gapPatchRounds,
                gapPatchSamples,
                gapPatchMaterials,
                beamWidth,
                beamCandidates,
                refineResolution
              })
        },
        result: lastResult ?? progress?.best ?? lastBestRef.current,
        diagnostic: progress?.diagnostic ?? lastDiagnosticRef.current
      });
      await navigator.clipboard.writeText(stringifyDiagnostics(data));
      onStatus(t('extra.blackAreaFill.copyDiagnostics.done'));
    } catch (err) {
      onStatus(t('extra.blackAreaFill.copyDiagnostics.failed', { message: String(err) }));
    }
  };

  const handleCancel = () => {
    finish();
    onStatus(t(whiteCamp ? 'extra.whiteFill.cancelled' : 'status.blackAreaFillCancelled'));
  };

  const handleStopAndApply = () => {
    if (discardStalePreview()) return;
    const stopped = session.current?.stopAndApply();
    const result = stopped ?? (whiteCamp ? progress?.best : null);
    if (!result) return;
    finish();
    try {
      const { count, groupId } = onReplaceGroupBatch(
        replaceExistingRef.current ? lastGroupId : null,
        result.decorations,
        groupName.trim() || t(whiteCamp ? 'extra.whiteFill.defaultGroupName' : 'extra.blackAreaFill.defaultGroupName')
      );
      if (groupId) {
        if (whiteCamp) setWhiteGroupId(groupId);
        else onLastGroupIdChange(groupId);
      }
      setLastResult(result);
      setResumeSnapshot({
        signature: draftSignature,
        decorations: result.decorations,
        groupId: groupId ?? (replaceExistingRef.current ? lastGroupId : null),
        coveredRatio: result.coveredRatio
      });
      onStatus(
        t(whiteCamp ? 'extra.whiteFill.generated' : 'status.blackAreaFillGenerated', {
          count,
          coverage: Math.floor(result.coveredRatio * 1000) / 10
        })
      );
    } catch (err) {
      fail(String(err));
    }
  };

  const runGenerate = async (
    replaceExisting: boolean,
    resumeConfig?: { initialMode: 'coverage' | 'compact'; decorations: readonly DecorationLayer[] }
  ) => {
    if (!canGenerate) return;
    const id = ++generation.current;
    generationRole.current = role;
    replaceExistingRef.current = replaceExisting;
    setRunning(true);
    setPaused(false);
    setSessionMode(resumeConfig?.initialMode ?? 'coverage');
    setLastResult(null);
    setProgress(null);
    setError(null);
    lastPrecision.current = undefined;
    lastDiagnosticRef.current = null;
    lastBestRef.current = null;
    try {
      const atlas = await loadDecorationsAtlasRgba();
      if (id !== generation.current) return;
      session.current = startBlackFillV2(
        {
          draft,
          whiteCamp,
          parts: decoOptions,
          atlas,
          underlay: decorationsBelow(role, insertDraftSettings, replaceExisting ? lastGroupId : null),
          options: {
            precisionSearch: true,
            blackThreshold,
            targetCoverage: targetCoveragePercent / 100,
            preferredLayerCount: requestedLayers,
            minDecoScale,
            maxLeakRatio: maxLeakPercent / 100,
            stallCompactSeconds: stallCompactMinutes * 60,
            compactMaxDropRatio: compactMaxDropPercent / 100,
            minLayerGainCells,
            concentrateCyan: whiteCamp === 'third' && concentrateCyan,
            maxLayerCount: whiteCamp ? whiteCap : !unlimitedBudget && strictLimit ? preferredLayerCount : undefined,
            positionRange: role.positionRange ?? DEFAULT_POSITION_RANGE,
            ...(whiteCamp
              ? {}
              : {
                  gapPatchRounds,
                  gapPatchSamples,
                  gapPatchMaterials,
                  beamWidth,
                  beamCandidates,
                  refineResolution
                })
          }
        },
        (update) => {
          if (id === generation.current) {
            if (update.precision) {
              lastPrecision.current = update.precision;
              if (update.precision.mode) setSessionMode(update.precision.mode);
              if (update.precision.paused !== undefined) setPaused(update.precision.paused);
            }
            if (update.diagnostic) lastDiagnosticRef.current = update.diagnostic;
            if (update.best) lastBestRef.current = update.best;
            setProgress(update);
          }
        },
        (message) => {
          if (id === generation.current) fail(message);
        },
        resumeConfig
          ? {
              initialMode: resumeConfig.initialMode,
              resumeDecorations: resumeConfig.decorations
            }
          : undefined
      );
    } catch (err) {
      if (id === generation.current) fail(String(err));
    }
  };

  const handleToggleMode = () => {
    const next = sessionMode === 'compact' ? 'coverage' : 'compact';
    setSessionMode(next);
    session.current?.setMode?.(next);
  };

  const handleTogglePause = () => {
    const next = !paused;
    setPaused(next);
    session.current?.setPaused?.(next);
  };

  const handleUseWhiteChange = (value: boolean) => {
    if (useWhite === value) return;
    setUseWhite(value);
    setLastResult(null);
    setError(null);
    setGroupName(t(value ? 'extra.whiteFill.defaultGroupName' : 'extra.blackAreaFill.defaultGroupName'));
  };

  useEffect(() => {
    if (useWhite && !whiteCamp) {
      setUseWhite(false);
      setGroupName(t('extra.blackAreaFill.defaultGroupName'));
      setLastResult(null);
    }
  }, [useWhite, whiteCamp]);

  const handleCompactMaxDropPercentChange = (next: number) => {
    setCompactMaxDropPercent(next);
    session.current?.setCompactDropBudget?.(next / 100);
  };

  return {
    camp,
    useWhite,
    whiteCamp,
    handleUseWhiteChange,
    dumpDrafts,
    activeDumpIndex,
    containment,
    running,
    paused,
    sessionMode,
    progress,
    lastResult,
    error,
    activeBestCount,
    canGenerate,
    canReplaceExisting,
    canResumeApplied,
    resumeSnapshot,
    settings: {
      blackThreshold,
      setBlackThreshold,
      targetCoveragePercent,
      setTargetCoveragePercent,
      minDecoScale,
      setMinDecoScale,
      maxLeakPercent,
      setMaxLeakPercent,
      stallCompactMinutes,
      setStallCompactMinutes,
      compactMaxDropPercent,
      handleCompactMaxDropPercentChange,
      minLayerGainCells,
      setMinLayerGainCells,
      preferredLayerCount,
      setPreferredLayerCount,
      unlimitedBudget,
      setUnlimitedBudget,
      syncStagePreview,
      setSyncStagePreview,
      concentrateCyan,
      setConcentrateCyan,
      whiteLimit,
      setWhiteLimit,
      whiteUnlimited,
      setWhiteUnlimited,
      validWhiteCap,
      strictLimit,
      setStrictLimit,
      gapPatchRounds,
      setGapPatchRounds,
      gapPatchSamples,
      setGapPatchSamples,
      gapPatchMaterials,
      setGapPatchMaterials,
      beamWidth,
      setBeamWidth,
      beamCandidates,
      setBeamCandidates,
      refineResolution,
      setRefineResolution,
      groupName,
      setGroupName
    },
    runGenerate,
    handleStopAndApply,
    handleCancel,
    handleToggleMode,
    handleTogglePause,
    handleCopyDiagnostics
  };
}
