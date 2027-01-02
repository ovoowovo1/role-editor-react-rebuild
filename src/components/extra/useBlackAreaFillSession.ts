import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { normalizeCampCode } from '../../data/options';
import { useCommittedRef } from '../../hooks/useCommittedRef';
import { t } from '../../i18n';
import { decorationsBelow } from '../../lib/conversion/black-fill-v2/backdrop';
import type { BlackFillV2Progress, BlackFillV2Result } from '../../lib/conversion/black-fill-v2/types';
import { buildBlackAreaFillDiagnostics, type DiagnosticGrid, stringifyDiagnostics } from '../../lib/conversion/blackAreaFillDiagnostics';
import { validateDumpsInsideTarget } from '../../lib/conversion/blackAreaFillGeometry';
import { type FillSession, startBlackFillV2 } from '../../lib/conversion/blackAreaFillWorkerClient';
import { loadDecorationsAtlasRgba } from '../../lib/conversion/decorationRaster';
import type { InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import { type BlackAreaFillDraft, type BlackAreaFillStagePreview, getActiveDumpIndex, getDumpDrafts } from '../../types/blackAreaFill';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import { canReplaceExistingGroup } from './PinDraftControls';
import { useBlackAreaFillSettings } from './useBlackAreaFillSettings';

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
  onReplaceGroupBatch(replaceGroupId: string | null, decorations: DecorationLayer[], groupName: string): { count: number; groupId: string | null };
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
  const whiteCamp: 'third' | 'royal' | undefined = useWhite && (camp === 'third' || camp === 'royal') ? camp : undefined;
  const [whiteGroupId, setWhiteGroupId] = useState<string | null>(null);
  const lastGroupId = whiteCamp ? whiteGroupId : blackGroupId;

  const session = useRef<FillSession | null>(null);
  const { whiteCap, requestedLayers, settings } = useBlackAreaFillSettings(whiteCamp, ratio => {
    session.current?.setCompactDropBudget?.(ratio);
  });

  const [paused, setPaused] = useState(false);
  const [sessionMode, setSessionMode] = useState<'coverage' | 'compact'>('coverage');
  const [resumeSnapshot, setResumeSnapshot] = useState<BlackAreaFillResumeSnapshot | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<BlackFillV2Progress | null>(null);
  const [lastResult, setLastResult] = useState<BlackFillV2Result | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lastDiagnosticRef = useRef<DiagnosticGrid | null>(null);
  const lastBestRef = useRef<BlackFillV2Result | null>(null);
  const generation = useRef(0);
  const generationRole = useRef<RoleDocument | null>(null);
  const replaceExistingRef = useRef(false);
  const onPreviewChangeRef = useCommittedRef(onPreviewChange);
  const lastPrecision = useRef<BlackFillV2Progress['precision']>(undefined);

  const activeDecorations = progress?.best?.decorations;
  const activeBestCount = activeDecorations?.length ?? 0;

  useEffect(
    () => () => {
      generation.current++;
      generationRole.current = null;
      session.current?.cancel();
      session.current = null;
      onPreviewChangeRef.current?.(null);
    },
    []
  );

  useEffect(() => {
    onPreviewChangeRef.current?.(
      running && generationRole.current === role && settings.syncStagePreview && activeDecorations?.length
        ? {
            decorations: activeDecorations,
            hideGroupId: replaceExistingRef.current ? lastGroupId : null
          }
        : null
    );
  }, [activeDecorations, lastGroupId, role, running, settings.syncStagePreview]);

  const dumpDrafts = useMemo(() => getDumpDrafts(draft), [draft]);
  const activeDumpIndex = getActiveDumpIndex(draft);
  const containment = useMemo(() => validateDumpsInsideTarget(draft.target, dumpDrafts), [draft.target, dumpDrafts]);

  const canGenerate = Boolean(!running && decoOptions.length > 0 && (!whiteCamp || settings.validWhiteCap) && containment.isContained);
  const canReplaceExisting = canReplaceExistingGroup(lastGroupId, role);

  const draftSignature = useMemo(
    () =>
      JSON.stringify({
        whiteCamp: whiteCamp ?? 'black',
        blackThreshold: settings.blackThreshold,
        target: draft.target.pins.map(p => [p.x, p.y]),
        dumps: dumpDrafts.map(d => d.pins.map(p => [p.x, p.y]))
      }),
    [whiteCamp, settings.blackThreshold, draft.target.pins, dumpDrafts]
  );

  const canResumeApplied = Boolean(
    !running && canGenerate && resumeSnapshot && resumeSnapshot.decorations.length > 0 && resumeSnapshot.signature === draftSignature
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
          whiteCamp === 'third' && settings.concentrateCyan ? 'extra.whiteFill.noPocketFit' : whiteCamp ? 'extra.whiteFill.empty' : 'status.blackAreaFillEmpty'
        );
    setError(text);
    onStatus(text);
  };

  const buildBlackCampTuningOptions = () =>
    whiteCamp
      ? {}
      : {
          gapPatchRounds: settings.gapPatchRounds,
          gapPatchSamples: settings.gapPatchSamples,
          gapPatchMaterials: settings.gapPatchMaterials,
          beamWidth: settings.beamWidth,
          beamCandidates: settings.beamCandidates,
          refineResolution: settings.refineResolution
        };

  const handleCopyDiagnostics = async () => {
    try {
      const data = buildBlackAreaFillDiagnostics({
        draft,
        whiteCamp,
        options: {
          blackThreshold: settings.blackThreshold,
          targetCoveragePercent: settings.targetCoveragePercent,
          minDecoScale: settings.minDecoScale,
          maxLeakPercent: settings.maxLeakPercent,
          stallCompactMinutes: settings.stallCompactMinutes,
          compactMaxDropPercent: settings.compactMaxDropPercent,
          minLayerGainCells: settings.minLayerGainCells,
          precision: progress?.precision ?? lastPrecision.current,
          preferredLayerCount: Number.isFinite(requestedLayers) ? requestedLayers : 'infinity',
          unlimitedBudget: whiteCamp ? whiteCap === undefined : settings.unlimitedBudget,
          strictLimit: !whiteCamp && !settings.unlimitedBudget ? settings.strictLimit : null,
          whiteLimit: whiteCamp ? (whiteCap ?? 'infinity') : null,
          concentrateCyan: whiteCamp === 'third' ? settings.concentrateCyan : null,
          ...buildBlackCampTuningOptions()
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
        settings.groupName.trim() || t(whiteCamp ? 'extra.whiteFill.defaultGroupName' : 'extra.blackAreaFill.defaultGroupName')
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

  const runGenerate = async (replaceExisting: boolean, resumeConfig?: { initialMode: 'coverage' | 'compact'; decorations: readonly DecorationLayer[] }) => {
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
            blackThreshold: settings.blackThreshold,
            targetCoverage: settings.targetCoveragePercent / 100,
            preferredLayerCount: requestedLayers,
            minDecoScale: settings.minDecoScale,
            maxLeakRatio: settings.maxLeakPercent / 100,
            stallCompactSeconds: settings.stallCompactMinutes * 60,
            compactMaxDropRatio: settings.compactMaxDropPercent / 100,
            minLayerGainCells: settings.minLayerGainCells,
            concentrateCyan: whiteCamp === 'third' && settings.concentrateCyan,
            maxLayerCount: whiteCamp ? whiteCap : !settings.unlimitedBudget && settings.strictLimit ? settings.preferredLayerCount : undefined,
            positionRange: role.positionRange ?? DEFAULT_POSITION_RANGE,
            ...buildBlackCampTuningOptions()
          }
        },
        update => {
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
        message => {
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
    settings.setGroupName(t(value ? 'extra.whiteFill.defaultGroupName' : 'extra.blackAreaFill.defaultGroupName'));
  };

  useEffect(() => {
    if (useWhite && !whiteCamp) {
      setUseWhite(false);
      settings.setGroupName(t('extra.blackAreaFill.defaultGroupName'));
      setLastResult(null);
    }
  }, [useWhite, whiteCamp, settings.setGroupName]);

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
    settings,
    runGenerate,
    handleStopAndApply,
    handleCancel,
    handleToggleMode,
    handleTogglePause,
    handleCopyDiagnostics
  };
}
