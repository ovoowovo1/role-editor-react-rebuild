import { normalizeCampCode } from '../../mock/options';
import type { InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import { decorationsBelow } from '../../lib/conversion/black-fill-v2/backdrop';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { t } from '../../i18n';
import {
  DEFAULT_BLACK_AREA_FILL_OPTIONS,
  getActiveDumpIndex,
  getDumpDrafts,
  withDumpDrafts,
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview,
  type BlackAreaFillZone
} from '../../types/blackAreaFill';
import type {
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode
} from '../../types/pinOutline';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import { loadDecorationsAtlasRgba } from '../../lib/conversion/decorationRaster';
import { validateDumpsInsideTarget } from '../../lib/conversion/blackAreaFillGeometry';
import { buildBlackAreaFillDiagnostics, stringifyDiagnostics, type DiagnosticGrid } from '../../lib/conversion/blackAreaFillDiagnostics';
import type { BlackFillV2Progress, BlackFillV2Result } from '../../lib/conversion/black-fill-v2/types';
import { startBlackFillV2, type FillSession } from '../../lib/conversion/blackAreaFillWorkerClient';
import { clamp } from '../../lib/math';
import { BlackAreaFillPreview, FillStats } from './BlackAreaFillPreviewGrid';
import { ExtraWarnings } from './ExtraActionStatus';
import { formatNumber } from './extraPanelModels';
import {
  PinEdgeEditorSection,
  PinStageModeButtons,
  canReplaceExistingGroup
} from './PinDraftControls';

export interface BlackAreaFillPanelProps {
  decoOptions: PartOption[];
  role: RoleDocument;
  insertDraftSettings: InsertDraftSettings;
  mode: PinOutlineInteractionMode;
  draft: BlackAreaFillDraft;
  lastGroupId: string | null;
  onModeChange(mode: PinOutlineInteractionMode): void;
  onDraftChange(draft: BlackAreaFillDraft, options?: PinOutlineDraftChangeOptions): void;
  onActiveZoneChange(zone: BlackAreaFillZone): void;
  onDeleteSelectedPin(): void;
  onClearZone(zone: BlackAreaFillZone): void;
  onAddDumpZone?(): void;
  onSelectDumpZone?(index: number): void;
  onRemoveDumpZone?(index: number): void;
  onClearAll(): void;
  onLastGroupIdChange(groupId: string | null): void;
  onPreviewChange?(preview: BlackAreaFillStagePreview | null): void;
  onReplaceGroupBatch(
    replaceGroupId: string | null,
    decorations: DecorationLayer[],
    groupName: string
  ): { count: number; groupId: string | null };
  onStatus(message: string): void;
}

export function BlackAreaFillPanel({
  decoOptions,
  role,
  insertDraftSettings,
  mode,
  draft,
  lastGroupId: blackGroupId,
  onModeChange,
  onDraftChange,
  onActiveZoneChange,
  onDeleteSelectedPin,
  onClearZone,
  onAddDumpZone,
  onSelectDumpZone,
  onRemoveDumpZone,
  onClearAll,
  onLastGroupIdChange,
  onPreviewChange,
  onReplaceGroupBatch,
  onStatus
}: BlackAreaFillPanelProps) {
  const camp = normalizeCampCode(role.camp);
  const [useWhite, setUseWhite] = useState(false);
  const whiteCamp = useWhite && (camp === 'third' || camp === 'royal') ? camp : undefined;
  const [whiteGroupId, setWhiteGroupId] = useState<string | null>(null);
  const lastGroupId = whiteCamp ? whiteGroupId : blackGroupId;
  const idPrefix = useId();
  const [blackThreshold, setBlackThreshold] = useState(DEFAULT_BLACK_AREA_FILL_OPTIONS.blackThreshold);
  const [targetCoveragePercent, setTargetCoveragePercent] = useState(100);
  const [minDecoScale, setMinDecoScale] = useState(0.05);
  const [maxLeakPercent, setMaxLeakPercent] = useState(0.02);
  const [stallCompactMinutes, setStallCompactMinutes] = useState(5);
  const [compactMaxDropPercent, setCompactMaxDropPercent] = useState(0);
  const [minLayerGainCells, setMinLayerGainCells] = useState(256);
  const [paused, setPaused] = useState(false);
  const [sessionMode, setSessionMode] = useState<'coverage' | 'compact'>('coverage');
  const [resumeSnapshot, setResumeSnapshot] = useState<{
    signature: string;
    decorations: DecorationLayer[];
    groupId: string | null;
    coveredRatio: number;
  } | null>(null);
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
  const onPreviewChangeRef = useRef(onPreviewChange);
  onPreviewChangeRef.current = onPreviewChange;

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
    onPreviewChangeRef.current?.(running && generationRole.current === role && syncStagePreview && activeDecorations?.length ? {
      decorations: activeDecorations,
      hideGroupId: replaceExistingRef.current ? lastGroupId : null
    } : null);
  }, [activeDecorations, lastGroupId, role, running, syncStagePreview]);

  const activeZone = draft.activeZone;
  const dumpDrafts = useMemo(() => getDumpDrafts(draft), [draft]);
  const activeDumpIndex = getActiveDumpIndex(draft);
  const activeDumpDraft = dumpDrafts[activeDumpIndex];
  const activeDraft: PinOutlineDraft = activeZone === 'target' ? draft.target : activeDumpDraft;

  const containment = useMemo(
    () => validateDumpsInsideTarget(draft.target, dumpDrafts),
    [draft.target, dumpDrafts]
  );
  const activeDumpResult = containment.dumpResults[activeDumpIndex];
  const dumpHasOutOfBounds = Boolean(
    containment.targetClosed &&
    containment.hasOutOfBoundsDump
  );
  const canGenerate = Boolean(
    !running &&
    decoOptions.length > 0 &&
    (!whiteCamp || validWhiteCap) &&
    containment.isContained
  );
  const canReplaceExisting = canReplaceExistingGroup(lastGroupId, role);

  const patchActiveZoneDraft = (nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
    let nextDraft: BlackAreaFillDraft;
    if (activeZone === 'target') {
      nextDraft = { ...draft, target: nextZoneDraft };
    } else {
      const nextDumps = dumpDrafts.slice();
      nextDumps[activeDumpIndex] = nextZoneDraft;
      nextDraft = withDumpDrafts(draft, nextDumps, activeDumpIndex);
    }
    onDraftChange(nextDraft, options);
  };

  const draftSignature = useMemo(() => JSON.stringify({
    whiteCamp: whiteCamp ?? 'black',
    blackThreshold,
    target: draft.target.pins.map(p => [p.x, p.y]),
    dumps: dumpDrafts.map(d => d.pins.map(p => [p.x, p.y]))
  }), [whiteCamp, blackThreshold, draft.target.pins, dumpDrafts]);

  const canResumeApplied = Boolean(
    !running &&
    canGenerate &&
    resumeSnapshot &&
    resumeSnapshot.decorations.length > 0 &&
    resumeSnapshot.signature === draftSignature
  );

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

  const handleCancel = () => {
    finish();
    onStatus(t(whiteCamp ? 'extra.whiteFill.cancelled' : 'status.blackAreaFillCancelled'));
  };

  const fail = (message: string | null) => {
    finish();
    const text = message ? t(whiteCamp ? 'extra.whiteFill.failed' : 'status.blackAreaFillFailed', { message }) : t(whiteCamp === 'third' && concentrateCyan ? 'extra.whiteFill.noPocketFit' : whiteCamp ? 'extra.whiteFill.empty' : 'status.blackAreaFillEmpty');
    setError(text);
    onStatus(text);
  };

  const handleStopAndApply = () => {
    if (discardStalePreview()) return;
    const stopped = session.current?.stopAndApply();
    // React may have another worker message queued. Apply the exact white
    // snapshot shown when the user clicked, including its matching metrics.
    const result = whiteCamp && stopped ? progress?.best : stopped;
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
      onStatus(t(whiteCamp ? 'extra.whiteFill.generated' : 'status.blackAreaFillGenerated', { count, coverage: Math.floor(result.coveredRatio * 1000) / 10 }));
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
      session.current = startBlackFillV2({
        draft, whiteCamp, parts: decoOptions, atlas,
        underlay: decorationsBelow(role, insertDraftSettings, replaceExisting ? lastGroupId : null),
        options: { precisionSearch: true, blackThreshold, targetCoverage: targetCoveragePercent / 100,
          preferredLayerCount: requestedLayers,
          minDecoScale,
          maxLeakRatio: maxLeakPercent / 100,
          stallCompactSeconds: stallCompactMinutes * 60,
          compactMaxDropRatio: compactMaxDropPercent / 100,
          minLayerGainCells,
          concentrateCyan: whiteCamp === 'third' && concentrateCyan,
          maxLayerCount: whiteCamp ? whiteCap
            : !unlimitedBudget && strictLimit ? preferredLayerCount : undefined,
          positionRange: role.positionRange ?? DEFAULT_POSITION_RANGE,
          ...(whiteCamp ? {} : {
            gapPatchRounds,
            gapPatchSamples,
            gapPatchMaterials,
            beamWidth,
            beamCandidates,
            refineResolution,
          }) }
      }, update => {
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
      }, message => {
        if (id === generation.current) fail(message);
      }, resumeConfig ? {
        initialMode: resumeConfig.initialMode,
        resumeDecorations: resumeConfig.decorations
      } : undefined);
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

  const whiteStats = whiteCamp ? (running ? progress?.best : lastResult)?.verification : undefined;
  const warningMessages = lastResult && lastResult.coveredRatio < targetCoveragePercent / 100
    ? [t('extra.blackAreaFill.warning.partialCoverage', { coverage: Math.floor(lastResult.coveredRatio * 1000) / 10 })]
    : [];

  return (
    <div className="pin-outline-panel" data-testid="black-area-fill-panel">
      <div className="extra-section extra-section-first pin-outline-compact-block">
        {(camp === 'third' || camp === 'royal') && (
          <div className="extra-segmented">
            {[false, true].map(value => (
              <button key={String(value)} type="button" disabled={running}
                className={useWhite === value ? 'selected' : ''}
                aria-pressed={useWhite === value}
                onClick={() => {
                  if (useWhite === value) return;
                  setUseWhite(value);
                  setLastResult(null);
                  setError(null);
                  setGroupName(t(value ? 'extra.whiteFill.defaultGroupName' : 'extra.blackAreaFill.defaultGroupName'));
                }}>
                {t(value ? 'extra.whiteFill.white' : 'extra.whiteFill.black')}
              </button>
            ))}
          </div>
        )}
        <div className="pin-outline-row">
          <strong>{t('extra.blackAreaFill.zoneTitle')}</strong>
        </div>
        <div className="extra-segmented" role="group" aria-label={t('extra.blackAreaFill.zoneTitle')}>
          <button
            type="button"
            className={activeZone === 'target' ? 'selected' : ''}
            aria-pressed={activeZone === 'target'}
            data-testid="black-fill-zone-target"
            disabled={running}
            onClick={() => onActiveZoneChange('target')}
          >
            <span aria-hidden="true" className="black-fill-zone-dot target" />
            {t(whiteCamp ? 'extra.whiteFill.zone.target' : 'extra.blackAreaFill.zone.target')} ({draft.target.pins.length})
          </button>
          <button
            type="button"
            className={activeZone === 'dump' ? 'selected' : ''}
            aria-pressed={activeZone === 'dump'}
            data-testid="black-fill-zone-dump"
            disabled={running}
            onClick={() => onActiveZoneChange('dump')}
          >
            <span aria-hidden="true" className="black-fill-zone-dot dump" />
            {t(whiteCamp ? 'extra.whiteFill.zone.dump' : 'extra.blackAreaFill.zone.dump')} ({activeDumpDraft.pins.length})
          </button>
        </div>
        <div className="black-fill-dump-list" data-testid="black-fill-dump-list">
          <div className="pin-outline-row">
            <strong>{t(whiteCamp ? 'extra.whiteFill.dumpListTitle' : 'extra.blackAreaFill.dumpListTitle')}</strong>
            <button
              type="button"
              className="primary-button subtle"
              data-testid="black-fill-dump-add"
              disabled={running}
              onClick={() => {
                if (onAddDumpZone) {
                  onAddDumpZone();
                } else {
                  const nextDumps = [...dumpDrafts, { pins: [], edgesByPinId: {}, selectedPinId: null, selectedEdgePinId: null }];
                  onDraftChange(withDumpDrafts({ ...draft, activeZone: 'dump' }, nextDumps, nextDumps.length - 1));
                }
              }}
            >
              {t(whiteCamp ? 'extra.whiteFill.addDump' : 'extra.blackAreaFill.addDump')}
            </button>
          </div>
          <div className="black-fill-dump-items" role="list">
            {dumpDrafts.map((item, idx) => {
              const isSelected = activeZone === 'dump' && idx === activeDumpIndex;
              const res = containment.dumpResults[idx];
              const hasErr = Boolean(
                item.pins.length > 0 && (
                  !res?.dumpClosed ||
                  (res.outOfBoundsPinIds.size > 0 || res.outOfBoundsEdgePinIds.size > 0) ||
                  Object.keys(res.dumpEdgeErrors).length > 0
                )
              );
              return (
                <div key={idx} className="pin-outline-row" role="listitem" style={{ gap: '4px', marginTop: '4px' }}>
                  <button
                    type="button"
                    className={`primary-button subtle${isSelected ? ' selected' : ''}`}
                    data-testid={`black-fill-dump-item-${idx}`}
                    aria-pressed={isSelected}
                    disabled={running}
                    style={{
                      flex: 1,
                      justifyContent: 'space-between',
                      borderColor: hasErr ? '#f87171' : isSelected ? '#fb923c' : undefined
                    }}
                    onClick={() => {
                      if (onSelectDumpZone) {
                        onSelectDumpZone(idx);
                      } else {
                        onDraftChange(withDumpDrafts({ ...draft, activeZone: 'dump' }, dumpDrafts, idx));
                      }
                    }}
                  >
                    <span>
                      <span aria-hidden="true" className="black-fill-zone-dot dump" style={{ marginRight: '6px' }} />
                      {t('extra.blackAreaFill.dumpItem', { index: idx + 1 })}
                    </span>
                    <span>({item.pins.length})</span>
                  </button>
                  <button
                    type="button"
                    className="primary-button subtle"
                    data-testid={`black-fill-dump-remove-${idx}`}
                    aria-label={t('extra.blackAreaFill.removeDump')}
                    disabled={running || (dumpDrafts.length <= 1 && item.pins.length === 0)}
                    onClick={() => {
                      if (onRemoveDumpZone) {
                        onRemoveDumpZone(idx);
                      } else if (dumpDrafts.length > 1) {
                        const nextDumps = dumpDrafts.filter((_, i) => i !== idx);
                        const nextIdx = idx < activeDumpIndex ? activeDumpIndex - 1 : Math.min(activeDumpIndex, nextDumps.length - 1);
                        onDraftChange(withDumpDrafts(draft, nextDumps, nextIdx));
                      } else {
                        onClearZone('dump');
                      }
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        <details className="pin-outline-disclosure">
          <summary>{t('extra.pinOutline.helpSummary')}</summary>
          <p className="pin-outline-hint">{t(whiteCamp ? 'extra.whiteFill.zoneHint' : 'extra.blackAreaFill.zoneHint')}</p>
        </details>
        {activeZone === 'dump' && !containment.targetClosed ? (
          <p className="extra-message error" data-testid="black-fill-need-target-first">
            {t(whiteCamp ? 'extra.whiteFill.needTargetFirst' : 'extra.blackAreaFill.needTargetFirst')}
          </p>
        ) : null}
        {dumpHasOutOfBounds ? (
          <p className="extra-message error" data-testid="black-fill-out-of-bounds">
            {t(whiteCamp ? 'extra.whiteFill.outside' : 'extra.blackAreaFill.warning.dumpOutsideTarget')}
          </p>
        ) : null}
        {containment.hasUnclosedNonEmptyDump ? (
          <p className="extra-message error" data-testid="black-fill-dump-unclosed">
            {t('extra.blackAreaFill.warning.dumpUnclosed')}
          </p>
        ) : null}
      </div>

      <div className="extra-section pin-outline-compact-block">
        <div className="pin-outline-row">
          <strong>{t('extra.pinOutline.pinsTitle')}</strong>
          <span className="pin-outline-badge">{t('extra.pinOutline.pinCount', { count: activeDraft.pins.length })}</span>
        </div>
        <PinStageModeButtons
          mode={mode}
          testIdPrefix="black-fill-mode"
          disabled={running}
          includeAriaPressed
          onModeChange={onModeChange}
        />
        <div className="black-fill-mini-actions">
          <button
            type="button"
            className="primary-button subtle"
            disabled={running || activeDraft.pins.length === 0}
            onClick={onDeleteSelectedPin}
          >
            {t('extra.pinOutline.deletePin')}
          </button>
          <button
            type="button"
            className="primary-button subtle"
            disabled={running || activeDraft.pins.length === 0}
            onClick={() => onClearZone(activeZone)}
          >
            {t('extra.blackAreaFill.clearZone')}
          </button>
          <button
            type="button"
            className="primary-button subtle"
            disabled={running || (draft.target.pins.length === 0 && dumpDrafts.every((d) => d.pins.length === 0))}
            onClick={onClearAll}
          >
            {t('extra.blackAreaFill.clearAll')}
          </button>
        </div>
      </div>

      <div className="extra-section pin-outline-compact-block">
        <button
          type="button"
          className="primary-button subtle"
          data-testid="black-fill-copy-diagnostics"
          title={t('extra.blackAreaFill.copyDiagnostics.hint')}
          onClick={() => void handleCopyDiagnostics()}
        >
          {t('extra.blackAreaFill.copyDiagnostics')}
        </button>
      </div>

      <PinEdgeEditorSection
        draft={activeDraft}
        edgeErrors={activeZone === 'target' ? containment.targetEdgeErrors : (activeDumpResult?.dumpEdgeErrors ?? {})}
        edgeSelectTestId="black-fill-edge-select"
        disabled={running}
        onDraftChange={patchActiveZoneDraft}
      />

      <div className="extra-section pin-outline-compact-block">
        <div className="pin-outline-row">
          <strong>{t(whiteCamp ? 'extra.whiteFill.settingsTitle' : 'extra.blackAreaFill.settingsTitle')}</strong>
        </div>

        <div className="pin-outline-slider">
          <div className="pin-outline-row">
            <label htmlFor={`${idPrefix}-threshold`}>{t(whiteCamp ? 'extra.whiteFill.blackThreshold' : 'extra.blackAreaFill.blackThreshold')}</label>
            <strong className="black-fill-threshold-value">
              {blackThreshold}
              <span
                aria-hidden="true"
                className="black-fill-threshold-swatch"
                style={{ backgroundColor: whiteCamp ? `rgb(${255-blackThreshold}, ${255-blackThreshold}, ${255-blackThreshold})` : `rgb(${blackThreshold}, ${blackThreshold}, ${blackThreshold})` }}
              />
            </strong>
          </div>
          <input
            id={`${idPrefix}-threshold`}
            type="range"
            min={4}
            max={64}
            step={1}
            disabled={running}
            value={blackThreshold}
            onChange={(e) => setBlackThreshold(clamp(Number(e.target.value), 4, 64))}
          />
        </div>

        <div className="pin-outline-slider">
          <div className="pin-outline-row">
            <label htmlFor={`${idPrefix}-target-coverage`}>{t('extra.blackAreaFill.targetCoverage')}</label>
            <strong>{targetCoveragePercent}%</strong>
          </div>
          <input
            id={`${idPrefix}-target-coverage`}
            data-testid="black-fill-target-coverage"
            type="range"
            min={90}
            max={100}
            step={1}
            disabled={running}
            value={targetCoveragePercent}
            onChange={(e) => setTargetCoveragePercent(clamp(Number(e.target.value), 90, 100))}
          />
        </div>

        <div className="pin-outline-slider">
          <div className="pin-outline-row">
            <label htmlFor={`${idPrefix}-min-scale`}>{t('extra.blackAreaFill.minDecoScale')}</label>
            <strong>{minDecoScale.toFixed(3)}</strong>
          </div>
          <input
            id={`${idPrefix}-min-scale`}
            data-testid="black-fill-min-scale"
            type="range"
            min={0.001}
            max={0.2}
            step={0.001}
            disabled={running}
            value={minDecoScale}
            onChange={(e) => setMinDecoScale(clamp(Number(e.target.value), 0.001, 0.2))}
          />
          <p className="pin-outline-hint">{t('extra.blackAreaFill.minDecoScaleHint')}</p>
        </div>

        <div className="pin-outline-slider">
          <div className="pin-outline-row">
            <label htmlFor={`${idPrefix}-max-leak`}>{t('extra.blackAreaFill.maxLeakPercent')}</label>
            <strong>{maxLeakPercent.toFixed(2)}%</strong>
          </div>
          <input
            id={`${idPrefix}-max-leak`}
            data-testid="black-fill-max-leak"
            type="range"
            min={0}
            max={1}
            step={0.01}
            disabled={running}
            value={maxLeakPercent}
            onChange={(e) => setMaxLeakPercent(clamp(Number(e.target.value), 0, 1))}
          />
          <p className="pin-outline-hint">{t('extra.blackAreaFill.maxLeakPercentHint')}</p>
        </div>

        {!whiteCamp && <>
        <div className="pin-outline-row">
          <label htmlFor={`${idPrefix}-stall-minutes`}>{t('extra.blackAreaFill.stallCompactMinutes')}</label>
          <input
            id={`${idPrefix}-stall-minutes`}
            data-testid="black-fill-stall-minutes"
            type="number"
            min={0}
            max={60}
            step={1}
            disabled={running}
            value={stallCompactMinutes}
            style={{ width: '5em' }}
            onChange={(e) => setStallCompactMinutes(clamp(Math.floor(Number(e.target.value) || 0), 0, 60))}
          />
        </div>
        <p className="pin-outline-hint">{t('extra.blackAreaFill.stallCompactMinutesHint')}</p>
        </>}

        <div className="pin-outline-row">
          <label htmlFor={`${idPrefix}-compact-drop`}>{t('extra.blackAreaFill.compactMaxDropPercent')}</label>
          <input
            id={`${idPrefix}-compact-drop`}
            data-testid="black-fill-compact-drop"
            type="number"
            min={0}
            max={0.5}
            step={0.01}
            value={compactMaxDropPercent}
            style={{ width: '5em' }}
            onChange={(e) => {
              const raw = Number(e.target.value);
              const next = Number.isFinite(raw) ? clamp(raw, 0, 0.5) : 0;
              setCompactMaxDropPercent(next);
              session.current?.setCompactDropBudget?.(next / 100);
            }}
          />
        </div>
        <p className="pin-outline-hint">{t('extra.blackAreaFill.compactMaxDropPercentHint')}</p>

        {whiteCamp ? (
          <div className="pin-outline-slider">
            <div className="pin-outline-row">
              <label htmlFor={`${idPrefix}-white-cap`}>{t('extra.whiteFill.cap')}</label>
              <input id={`${idPrefix}-white-cap`} type="number" min={1} step={1}
                data-testid="white-fill-limit" disabled={running || whiteUnlimited}
                value={whiteUnlimited ? '' : whiteLimit} placeholder={whiteUnlimited ? '∞' : '500'}
                aria-invalid={!validWhiteCap} style={{width:'7em'}}
                onChange={event => setWhiteLimit(event.target.value)} />
            </div>
            <label className="black-fill-checkbox">
              <input type="checkbox" data-testid="white-fill-unlimited-budget"
                checked={whiteUnlimited} disabled={running}
                onChange={event => setWhiteUnlimited(event.target.checked)} />
              <span>{t('extra.blackAreaFill.unlimited')}</span>
            </label>
            {whiteCamp === 'third' && (
              <label className="black-fill-checkbox">
                <input type="checkbox" checked={concentrateCyan} disabled={running}
                  onChange={event => setConcentrateCyan(event.target.checked)} />
                <span>{t('extra.whiteFill.concentrateCyan')}</span>
              </label>
            )}
            <p className="pin-outline-hint">{t(validWhiteCap ? 'extra.whiteFill.hint' : 'extra.whiteFill.invalidCap')}</p>
          </div>
        ) : (
          <div className="pin-outline-slider">
            <div className="pin-outline-row">
              <label htmlFor={`${idPrefix}-preferred-layers`}>{t('extra.blackAreaFill.preferredLayerCount')}</label>
              <input
                id={`${idPrefix}-preferred-layers`}
                type="number"
                min={1}
                step={1}
                data-testid="black-fill-preferred-layers"
                disabled={running}
                value={unlimitedBudget ? '' : preferredLayerCount}
                placeholder={unlimitedBudget ? '∞' : undefined}
                style={{ width: '7em' }}
                onChange={(event) => {
                  const val = event.target.value;
                  if (val === '') {
                    setUnlimitedBudget(true);
                  } else {
                    setUnlimitedBudget(false);
                    setPreferredLayerCount(Math.max(1, Math.floor(Number(val))));
                  }
                }}
              />
            </div>
            <label className="black-fill-checkbox">
              <input
                type="checkbox"
                data-testid="black-fill-unlimited-budget"
                checked={unlimitedBudget}
                disabled={running}
                onChange={(event) => setUnlimitedBudget(event.target.checked)}
              />
              <span>{t('extra.blackAreaFill.unlimited')}</span>
            </label>
            <p className="pin-outline-hint">
              {unlimitedBudget
                ? t('extra.blackAreaFill.unlimitedHint')
                : strictLimit ? t('extra.blackAreaFill.limitHint') : t('extra.blackAreaFill.budgetHint')}
            </p>
          </div>
        )}

        <details className="pin-outline-disclosure">
          <summary>{t('extra.blackAreaFill.advancedSummary')}</summary>
          <div className="pin-outline-advanced-fields">
            {!whiteCamp && !unlimitedBudget ? (
              <label className="black-fill-checkbox">
                <input
                  type="checkbox"
                  data-testid="black-fill-strict-limit"
                  checked={strictLimit}
                  disabled={running}
                  onChange={(event) => setStrictLimit(event.target.checked)}
                />
                <span>{t('extra.blackAreaFill.strictLimit')}</span>
              </label>
            ) : null}

            {!whiteCamp ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' }}>
                <div>
                  <div className="pin-outline-row">
                    <label htmlFor={`${idPrefix}-gap-rounds`}>缺口補丁最大輪數</label>
                    <input id={`${idPrefix}-gap-rounds`} type="number" min={1} max={30} step={1}
                      disabled={running} value={gapPatchRounds} style={{ width: '5em' }}
                      onChange={(e) => setGapPatchRounds(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
                  </div>
                  <p className="pin-outline-hint">
                    越高越能在邊緣細縫補入更多小圖層（預設 6，建議 1~30）。
                    {gapPatchRounds > 30 ? ' ⚠️ 已超過建議上限，可能會明顯變慢。' : ''}
                  </p>
                </div>
                <div>
                  <div className="pin-outline-row">
                    <label htmlFor={`${idPrefix}-gap-samples`}>缺口補丁每輪採樣數</label>
                    <input id={`${idPrefix}-gap-samples`} type="number" min={1} max={600} step={10}
                      disabled={running} value={gapPatchSamples} style={{ width: '5em' }}
                      onChange={(e) => setGapPatchSamples(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
                  </div>
                  <p className="pin-outline-hint">
                    每輪產生的貼邊候選姿態數量（預設 120，建議 20~600）。
                    {gapPatchSamples > 600 ? ' ⚠️ 已超過建議上限，可能會明顯變慢。' : ''}
                  </p>
                </div>
                <div>
                  <div className="pin-outline-row">
                    <label htmlFor={`${idPrefix}-gap-materials`}>缺口補丁素材數</label>
                    <input id={`${idPrefix}-gap-materials`} type="number" min={1} max={30} step={1}
                      disabled={running} value={gapPatchMaterials} style={{ width: '5em' }}
                      onChange={(e) => setGapPatchMaterials(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
                  </div>
                  <p className="pin-outline-hint">
                    從素材池取前幾個小素材來補洞（預設 10，建議 1~30）。
                    {gapPatchMaterials > 30 ? ' ⚠️ 已超過建議上限，超過素材池總數時會自動取全部。' : ''}
                  </p>
                </div>
                <div>
                  <div className="pin-outline-row">
                    <label htmlFor={`${idPrefix}-beam-width`}>Beam 搜尋寬度</label>
                    <input id={`${idPrefix}-beam-width`} type="number" min={1} max={8} step={1}
                      disabled={running} value={beamWidth} style={{ width: '5em' }}
                      onChange={(e) => setBeamWidth(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
                  </div>
                  <p className="pin-outline-hint">
                    每層保留多少個骨架候選，越大前期佈局越好（預設 4，建議 1~8）。
                    {beamWidth > 8 ? ' ⚠️ 已超過建議上限，搜尋量將大幅暴增！' : ''}
                  </p>
                </div>
                <div>
                  <div className="pin-outline-row">
                    <label htmlFor={`${idPrefix}-beam-candidates`}>每輪候選上限</label>
                    <input id={`${idPrefix}-beam-candidates`} type="number" min={1} max={8} step={1}
                      disabled={running} value={beamCandidates} style={{ width: '5em' }}
                      onChange={(e) => setBeamCandidates(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
                  </div>
                  <p className="pin-outline-hint">
                    每層 rank() 保留多少個角度/位置候選（預設 4，建議 1~8）。
                    {beamCandidates > 8 ? ' ⚠️ 已超過建議上限，搜尋量將大幅暴增！' : ''}
                  </p>
                </div>
                <div>
                  <div className="pin-outline-row">
                    <label htmlFor={`${idPrefix}-refine-res`}>精修網格解析度</label>
                    <input id={`${idPrefix}-refine-res`} type="number" min={120} max={300} step={10}
                      disabled={running} value={refineResolution} style={{ width: '5em' }}
                      onChange={(e) => setRefineResolution(Math.max(120, Math.floor(Number(e.target.value) || 120)))} />
                  </div>
                  <p className="pin-outline-hint">
                    越高邊緣貼合越精細（預設 180，建議 120~300）。
                    {refineResolution > 300 ? ' ⚠️ 已超過建議上限，記憶體與計算時間將大幅增加！' : ''}
                  </p>
                </div>
              </div>
            ) : null}

            <div className="pin-outline-row">
              <label htmlFor={`${idPrefix}-min-gain`}>{t('extra.blackAreaFill.minLayerGain')}</label>
              <input
                id={`${idPrefix}-min-gain`}
                data-testid="black-fill-min-gain"
                type="number"
                min={0}
                max={4096}
                step={32}
                disabled={running}
                value={minLayerGainCells}
                style={{ width: '5em' }}
                onChange={(e) => setMinLayerGainCells(clamp(Math.floor(Number(e.target.value) || 0), 0, 4096))}
              />
            </div>
            <p className="pin-outline-hint">{t('extra.blackAreaFill.minLayerGainHint')}</p>

            <label className="black-fill-checkbox">
              <input
                type="checkbox"
                data-testid="black-fill-sync-stage"
                checked={syncStagePreview}
                onChange={(e) => setSyncStagePreview(e.target.checked)}
              />
              <span>{t('extra.blackAreaFill.syncStagePreview')}</span>
            </label>

            <label className="extra-group-name" htmlFor={`${idPrefix}-group-name`}>
              <span>{t('extra.groupName')}</span>
              <input
                id={`${idPrefix}-group-name`}
                disabled={running}
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
              />
            </label>
          </div>
        </details>
      </div>

      {!containment.targetClosed || !containment.hasClosedDump ? (
        <p className="pin-outline-hint">{t(whiteCamp ? 'extra.whiteFill.both' : 'extra.blackAreaFill.needBothPolygons')}</p>
      ) : null}

      {running && progress?.best?.white && progress.best.leakSamples > 0 && (
        <p className="extra-message" role="status">
          {t('extra.whiteFill.residual', { percent: (100 * progress.best.leakRatio).toFixed(2) })}
        </p>
      )}
      <div className="extra-actions">
        {running ? (
          <>
            <button
              type="button"
              className="primary-button"
              data-testid="black-fill-stop-apply"
              disabled={activeBestCount <= 0}
              onClick={handleStopAndApply}
            >
              {t('extra.blackAreaFill.stopAndApply', { count: formatNumber(activeBestCount) })}
            </button>
            <button
              type="button"
              className="primary-button subtle"
              data-testid="black-fill-toggle-mode"
              disabled={
                activeBestCount <= 0 ||
                (!whiteCamp && sessionMode === 'compact' && (progress?.best?.coveredRatio ?? 0) >= targetCoveragePercent / 100)
              }
              onClick={handleToggleMode}
            >
              {t(sessionMode === 'compact' ? 'extra.blackAreaFill.switchToCoverage' : 'extra.blackAreaFill.switchToCompact')}
            </button>
            <button
              type="button"
              className="primary-button subtle"
              data-testid="black-fill-toggle-pause"
              onClick={handleTogglePause}
            >
              {t(paused ? 'extra.blackAreaFill.resume' : 'extra.blackAreaFill.pause')}
            </button>
            <button
              type="button"
              className="primary-button subtle"
              data-testid="black-fill-cancel"
              onClick={handleCancel}
            >
              {t('extra.blackAreaFill.cancel')}
            </button>
          </>
        ) : (
          <>
            {canResumeApplied && resumeSnapshot ? (
              <>
                <button
                  type="button"
                  className="primary-button"
                  data-testid="black-fill-resume-compact"
                  onClick={() => void runGenerate(Boolean(resumeSnapshot.groupId && canReplaceExisting), {
                    initialMode: 'compact',
                    decorations: resumeSnapshot.decorations
                  })}
                >
                  {t('extra.blackAreaFill.resumeFromAppliedCompact', { count: formatNumber(resumeSnapshot.decorations.length) })}
                </button>
                {whiteCamp || resumeSnapshot.coveredRatio < targetCoveragePercent / 100 ? (
                  <button
                    type="button"
                    className="primary-button subtle"
                    data-testid="black-fill-resume-coverage"
                    onClick={() => void runGenerate(Boolean(resumeSnapshot.groupId && canReplaceExisting), {
                      initialMode: 'coverage',
                      decorations: resumeSnapshot.decorations
                    })}
                  >
                    {t('extra.blackAreaFill.resumeFromAppliedCoverage')}
                  </button>
                ) : null}
              </>
            ) : null}
            {canReplaceExisting ? (
              <>
                <button
                  type="button"
                  className="primary-button"
                  data-testid="black-fill-generate-button"
                  disabled={!canGenerate}
                  onClick={() => void runGenerate(true)}
                >
                  {t('extra.blackAreaFill.regenerate')}
                </button>
                <button
                  type="button"
                  className="primary-button subtle"
                  disabled={!canGenerate}
                  onClick={() => void runGenerate(false)}
                >
                  {t('extra.blackAreaFill.generateAsNew')}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="primary-button"
                data-testid="black-fill-generate-button"
                disabled={!canGenerate}
                onClick={() => void runGenerate(false)}
              >
                {t(whiteCamp ? 'extra.whiteFill.generate' : 'extra.blackAreaFill.generate')}
              </button>
            )}
          </>
        )}
      </div>

      {lastResult && !running && <FillStats result={lastResult} />}
      <ExtraWarnings warnings={warningMessages} />
      {error ? <div className="extra-message error">{error}</div> : null}

      {whiteStats?.fullCovered !== undefined && whiteStats.total>0 && (
        <p className="pin-outline-hint">{t('extra.whiteFill.royalCoverage',{
          reachable:(100*whiteStats.covered/whiteStats.total).toFixed(3),
          full:(100*whiteStats.fullCovered/(whiteStats.total+(whiteStats.excludedBoundary??0))).toFixed(3),
          excluded:whiteStats.excludedBoundary??0
        })}</p>
      )}
      {running && whiteCamp && progress?.precision?.thirdGpu && (
        <p role="status" className="pin-outline-hint">
          {progress.precision.thirdDevice && <strong>{t(`extra.whiteFill.gpu.${progress.precision.thirdDevice}`)} · </strong>}
          {!!progress.precision.whiteSearch?.round && <span>
            {t('extra.whiteFill.gpu.round', { count: progress.precision.whiteSearch.round })} · </span>}
          {t(`extra.whiteFill.gpu.${progress.precision.thirdGpu}`)}
        </p>
      )}
      {running && progress && <BlackAreaFillPreview progress={progress} />}
    </div>
  );
}
