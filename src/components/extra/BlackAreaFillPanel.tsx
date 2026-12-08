import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { t } from '../../i18n';
import {
  BLACK_AREA_FILL_STRATEGIES,
  DEFAULT_BLACK_AREA_FILL_OPTIONS,
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview,
  type BlackAreaFillStrategyId,
  type BlackAreaFillStrategySnapshot,
  type BlackAreaFillZone
} from '../../types/blackAreaFill';
import type {
  PinEdgeMode,
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode
} from '../../types/pinOutline';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import { loadDecorationsAtlasRgba } from '../../lib/conversion/blackAreaFillMaterials';
import { validateDumpInsideTarget } from '../../lib/conversion/blackAreaFillGeometry';
import type { BlackAreaFillResult } from '../../lib/conversion/blackAreaFillToDeco';
import {
  startBlackAreaFillPortfolioSession,
  type BlackAreaFillPortfolioHandle
} from '../../lib/conversion/blackAreaFillWorkerClient';
import {
  defaultCurveControlPoint,
  getEdgeConfig
} from '../../lib/conversion/pinOutlineGeometry';
import { clamp, round } from '../../lib/math';
import { BlackAreaFillPreviewGrid } from './BlackAreaFillPreviewGrid';
import { ExtraWarnings } from './ExtraActionStatus';
import { formatNumber } from './extraPanelModels';

export interface BlackAreaFillPanelProps {
  decoOptions: PartOption[];
  role: RoleDocument;
  mode: PinOutlineInteractionMode;
  draft: BlackAreaFillDraft;
  lastGroupId: string | null;
  onModeChange(mode: PinOutlineInteractionMode): void;
  onDraftChange(draft: BlackAreaFillDraft, options?: PinOutlineDraftChangeOptions): void;
  onActiveZoneChange(zone: BlackAreaFillZone): void;
  onDeleteSelectedPin(): void;
  onClearZone(zone: BlackAreaFillZone): void;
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

const INTERACTION_MODES: readonly PinOutlineInteractionMode[] = ['add', 'edit', 'off'];
const EDGE_MODES: readonly PinEdgeMode[] = ['line', 'curve'];

export function BlackAreaFillPanel({
  decoOptions,
  role,
  mode,
  draft,
  lastGroupId,
  onModeChange,
  onDraftChange,
  onActiveZoneChange,
  onDeleteSelectedPin,
  onClearZone,
  onClearAll,
  onLastGroupIdChange,
  onPreviewChange,
  onReplaceGroupBatch,
  onStatus
}: BlackAreaFillPanelProps) {
  const idPrefix = useId();
  const [blackThreshold, setBlackThreshold] = useState(DEFAULT_BLACK_AREA_FILL_OPTIONS.blackThreshold);
  const [targetCoveragePercent, setTargetCoveragePercent] = useState(
    Math.round(DEFAULT_BLACK_AREA_FILL_OPTIONS.targetCoverage * 100)
  );
  const [syncStagePreview, setSyncStagePreview] = useState(true);
  const [groupName, setGroupName] = useState(() => t('extra.blackAreaFill.defaultGroupName'));
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [snapshots, setSnapshots] = useState<Record<BlackAreaFillStrategyId, BlackAreaFillStrategySnapshot> | null>(null);
  const [championId, setChampionId] = useState<BlackAreaFillStrategyId | null>(null);
  const [lockedStrategy, setLockedStrategy] = useState<BlackAreaFillStrategyId | null>(null);
  const [lastResult, setLastResult] = useState<BlackAreaFillResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const portfolioRef = useRef<BlackAreaFillPortfolioHandle | null>(null);
  const replaceExistingRef = useRef(false);
  const onPreviewChangeRef = useRef(onPreviewChange);
  onPreviewChangeRef.current = onPreviewChange;

  const activeStrategyId: BlackAreaFillStrategyId =
    lockedStrategy ?? championId ?? 'edge-flush';
  const activeSnapshot = snapshots ? snapshots[activeStrategyId] : null;
  const activeDecorations = activeSnapshot?.decorations ?? [];
  const activeBestCount = running
    ? (activeSnapshot?.bestLayerCount ?? 0)
    : (lastResult?.decorations.length ?? 0);
  const anyInCoverPhase = Boolean(
    running &&
    snapshots &&
    BLACK_AREA_FILL_STRATEGIES.some((id) => snapshots[id].phase === 'cover' && !snapshots[id].done)
  );

  useEffect(() => {
    return () => {
      portfolioRef.current?.cancelAll();
      portfolioRef.current = null;
      onPreviewChangeRef.current?.(null);
    };
  }, []);

  useEffect(() => {
    if (!running || !syncStagePreview || activeDecorations.length === 0) {
      onPreviewChangeRef.current?.(null);
      return;
    }
    onPreviewChangeRef.current?.({
      decorations: activeDecorations,
      hideGroupId: replaceExistingRef.current ? lastGroupId : null
    });
  }, [activeDecorations, lastGroupId, running, syncStagePreview]);

  const activeZone = draft.activeZone;
  const activeDraft: PinOutlineDraft = draft[activeZone];

  const containment = useMemo(
    () => validateDumpInsideTarget(draft.target, draft.dump),
    [draft.dump, draft.target]
  );
  const dumpHasOutOfBounds = Boolean(
    containment.targetClosed &&
    draft.dump.pins.length > 0 &&
    (containment.outOfBoundsPinIds.size > 0 || containment.outOfBoundsEdgePinIds.size > 0)
  );
  const canGenerate = Boolean(
    !running &&
    decoOptions.length > 0 &&
    containment.isContained
  );
  const canReplaceExisting = Boolean(
    lastGroupId && (role.groups ?? []).some((group) => group.id === lastGroupId)
  );

  const edgeCount = activeDraft.pins.length >= 3
    ? activeDraft.pins.length
    : activeDraft.pins.length === 2
      ? 1
      : 0;
  const activeEdgeIndex = useMemo(() => {
    if (edgeCount === 0) return -1;
    if (activeDraft.selectedEdgePinId) {
      const idx = activeDraft.pins.findIndex((pin) => pin.id === activeDraft.selectedEdgePinId);
      if (idx >= 0 && idx < edgeCount) return idx;
    }
    return 0;
  }, [activeDraft.pins, activeDraft.selectedEdgePinId, edgeCount]);

  const activeEdgeStartPin = activeEdgeIndex >= 0 ? activeDraft.pins[activeEdgeIndex] : null;
  const activeEdgeEndPin = activeEdgeIndex >= 0 ? activeDraft.pins[(activeEdgeIndex + 1) % activeDraft.pins.length] : null;
  const activeEdgeConfig = activeEdgeStartPin ? getEdgeConfig(activeDraft, activeEdgeStartPin.id) : null;

  const patchActiveZoneDraft = (nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
    const nextDraft: BlackAreaFillDraft = activeZone === 'target'
      ? { ...draft, target: nextZoneDraft }
      : { ...draft, dump: nextZoneDraft };
    onDraftChange(nextDraft, options);
  };

  const setActiveEdgeMode = (nextMode: PinEdgeMode) => {
    if (!activeEdgeStartPin || !activeEdgeEndPin || !activeEdgeConfig) return;
    const nextConfig = { ...activeEdgeConfig, mode: nextMode };
    if (nextMode === 'curve' && (!Number.isFinite(nextConfig.controlX) || !Number.isFinite(nextConfig.controlY))) {
      const mid = defaultCurveControlPoint(activeEdgeStartPin, activeEdgeEndPin);
      nextConfig.controlX = round(mid.x, 2);
      nextConfig.controlY = round(mid.y, 2);
    }
    patchActiveZoneDraft(
      {
        ...activeDraft,
        edgesByPinId: {
          ...activeDraft.edgesByPinId,
          [activeEdgeStartPin.id]: nextConfig
        },
        selectedEdgePinId: activeEdgeStartPin.id
      },
      { recordHistory: true }
    );
  };

  const handleSkipToOptimize = () => {
    portfolioRef.current?.skipToOptimize();
  };

  const handleStopAndApply = async () => {
    const handle = portfolioRef.current;
    if (!handle || applying) return;
    setApplying(true);
    try {
      const result = await handle.stopAndApply(activeStrategyId);
      portfolioRef.current = null;
      setRunning(false);
      onPreviewChangeRef.current?.(null);

      if (result.cancelled) {
        onStatus(t('status.blackAreaFillCancelled'));
        return;
      }

      setLastResult(result);
      if (!result.decorations.length) {
        onStatus(t('status.blackAreaFillEmpty'));
        return;
      }

      const name = groupName.trim() || t('extra.blackAreaFill.defaultGroupName');
      const { count, groupId } = onReplaceGroupBatch(
        replaceExistingRef.current ? lastGroupId : null,
        result.decorations,
        name
      );
      if (groupId) onLastGroupIdChange(groupId);
      onStatus(
        t('status.blackAreaFillGenerated', {
          count,
          coverage: Math.round(result.coveredRatio * 100)
        })
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      onStatus(t('status.blackAreaFillFailed', { message }));
    } finally {
      portfolioRef.current = null;
      setApplying(false);
      setRunning(false);
      onPreviewChangeRef.current?.(null);
    }
  };

  const handleCancel = () => {
    portfolioRef.current?.cancelAll();
    portfolioRef.current = null;
    setRunning(false);
    setApplying(false);
    onPreviewChangeRef.current?.(null);
    onStatus(t('status.blackAreaFillCancelled'));
  };

  const runGenerate = async (replaceExisting: boolean) => {
    if (!canGenerate) return;
    const targetCoverage = clamp(targetCoveragePercent / 100, 0.9, 1.0);
    replaceExistingRef.current = replaceExisting;
    setRunning(true);
    setApplying(false);
    setError(null);
    setLockedStrategy(null);

    try {
      const atlas = await loadDecorationsAtlasRgba();
      const handle = startBlackAreaFillPortfolioSession(draft, decoOptions, atlas, {
        blackThreshold,
        targetCoverage,
        positionRange: role.positionRange,
        onUpdate: (update) => {
          setSnapshots(update.snapshots);
          setChampionId(update.championId);
        }
      });
      portfolioRef.current = handle;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setRunning(false);
      onStatus(t('status.blackAreaFillFailed', { message }));
    }
  };

  const warningMessages = useMemo(
    () => (lastResult?.warnings ?? []).map((w) => t(w.key as never, w.params)),
    [lastResult]
  );

  return (
    <div className="pin-outline-panel" data-testid="black-area-fill-panel">
      <div className="extra-section extra-section-first">
        <div className="extra-section-head">
          <strong>{t('extra.blackAreaFill.zoneTitle')}</strong>
        </div>
        <div className="extra-segmented" role="group" aria-label={t('extra.blackAreaFill.zoneTitle')}>
          <button
            type="button"
            className={activeZone === 'target' ? 'selected' : ''}
            data-testid="black-fill-zone-target"
            disabled={running}
            onClick={() => onActiveZoneChange('target')}
          >
            <span
              aria-hidden="true"
              style={{
                display: 'inline-block',
                width: 8,
                height: 8,
                borderRadius: '50%',
                backgroundColor: '#38bdf8',
                marginRight: 6
              }}
            />
            {t('extra.blackAreaFill.zone.target')} ({draft.target.pins.length})
          </button>
          <button
            type="button"
            className={activeZone === 'dump' ? 'selected' : ''}
            data-testid="black-fill-zone-dump"
            disabled={running}
            onClick={() => onActiveZoneChange('dump')}
          >
            <span
              aria-hidden="true"
              style={{
                display: 'inline-block',
                width: 8,
                height: 8,
                borderRadius: '50%',
                backgroundColor: '#f97316',
                marginRight: 6
              }}
            />
            {t('extra.blackAreaFill.zone.dump')} ({draft.dump.pins.length})
          </button>
        </div>
        <p className="extra-hint">{t('extra.blackAreaFill.zoneHint')}</p>
        {activeZone === 'dump' && !containment.targetClosed ? (
          <p className="extra-message error" data-testid="black-fill-need-target-first">
            {t('extra.blackAreaFill.needTargetFirst')}
          </p>
        ) : null}
        {dumpHasOutOfBounds ? (
          <p className="extra-message error" data-testid="black-fill-out-of-bounds">
            {t('extra.blackAreaFill.warning.dumpOutsideTarget')}
          </p>
        ) : null}
      </div>

      <div className="extra-section">
        <div className="extra-section-head">
          <strong>{t('extra.pinOutline.stageModeLabel')}</strong>
          <span>{t('extra.pinOutline.pinCount', { count: activeDraft.pins.length })}</span>
        </div>
        <div className="extra-segmented" role="group" aria-label={t('extra.pinOutline.stageModeLabel')}>
          {INTERACTION_MODES.map((m) => (
            <button
              key={m}
              type="button"
              className={mode === m ? 'selected' : ''}
              data-testid={`black-fill-mode-${m}`}
              disabled={running}
              onClick={() => onModeChange(m)}
            >
              {t(`extra.pinOutline.mode.${m}` as never)}
            </button>
          ))}
        </div>
        <div className="extra-actions" style={{ marginTop: 6 }}>
          <button
            type="button"
            className="secondary-button"
            disabled={running || activeDraft.pins.length === 0}
            onClick={onDeleteSelectedPin}
          >
            {t('extra.pinOutline.deletePin')}
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={running || activeDraft.pins.length === 0}
            onClick={() => onClearZone(activeZone)}
          >
            {t('extra.blackAreaFill.clearZone')}
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={running || (draft.target.pins.length === 0 && draft.dump.pins.length === 0)}
            onClick={onClearAll}
          >
            {t('extra.blackAreaFill.clearAll')}
          </button>
        </div>
      </div>

      {activeEdgeStartPin && activeEdgeConfig ? (
        <div className="extra-section">
          <div className="extra-section-head">
            <strong>{t('extra.pinOutline.edgeTitle')}</strong>
            <span>
              #{activeEdgeIndex + 1} → #{((activeEdgeIndex + 1) % activeDraft.pins.length) + 1}
            </span>
          </div>
          <div className="extra-segmented" role="group" aria-label={t('extra.pinOutline.edgeModeLabel')}>
            {EDGE_MODES.map((em) => (
              <button
                key={em}
                type="button"
                className={activeEdgeConfig.mode === em ? 'selected' : ''}
                disabled={running}
                onClick={() => setActiveEdgeMode(em)}
              >
                {t(`extra.pinOutline.edgeMode.${em}` as never)}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="extra-section">
        <div className="extra-section-head">
          <strong>{t('extra.blackAreaFill.settingsTitle')}</strong>
        </div>

        <label className="extra-field" htmlFor={`${idPrefix}-threshold`}>
          <span>
            {t('extra.blackAreaFill.blackThreshold')}: {blackThreshold}
            <span
              aria-hidden="true"
              style={{
                display: 'inline-block',
                width: 12,
                height: 12,
                borderRadius: 2,
                border: '1px solid rgba(255,255,255,0.35)',
                backgroundColor: `rgb(${blackThreshold}, ${blackThreshold}, ${blackThreshold})`,
                marginLeft: 6,
                verticalAlign: 'middle'
              }}
            />
          </span>
          <input
            id={`${idPrefix}-threshold`}
            type="range"
            min={16}
            max={64}
            step={1}
            disabled={running}
            value={blackThreshold}
            onChange={(e) => setBlackThreshold(clamp(Number(e.target.value), 16, 64))}
          />
        </label>

        <label className="extra-field" htmlFor={`${idPrefix}-target-coverage`}>
          <span>
            {t('extra.blackAreaFill.targetCoverage')}: {targetCoveragePercent}%
          </span>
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
        </label>

        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 12,
            margin: '6px 0',
            cursor: 'pointer'
          }}
        >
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

      <div className="extra-section">
        {!containment.targetClosed || !containment.dumpClosed ? (
          <p className="extra-hint">{t('extra.blackAreaFill.needBothPolygons')}</p>
        ) : null}

        <div className="extra-actions" style={{ flexWrap: 'wrap', gap: 6 }}>
          {running ? (
            <>
              {anyInCoverPhase ? (
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="black-fill-skip-optimize"
                  disabled={applying || activeBestCount <= 0}
                  onClick={handleSkipToOptimize}
                >
                  {t('extra.blackAreaFill.skipToOptimize')}
                </button>
              ) : null}
              <button
                type="button"
                className="primary-button"
                data-testid="black-fill-stop-apply"
                disabled={applying || activeBestCount <= 0}
                onClick={() => void handleStopAndApply()}
              >
                {t('extra.blackAreaFill.stopAndApplyStrategy', {
                  strategy: t(`extra.blackAreaFill.strategy.${activeStrategyId}` as never),
                  count: formatNumber(activeBestCount)
                })}
              </button>
              <button
                type="button"
                className="secondary-button"
                data-testid="black-fill-cancel"
                disabled={applying}
                onClick={handleCancel}
              >
                {t('extra.blackAreaFill.cancel')}
              </button>
            </>
          ) : canReplaceExisting ? (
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
                className="secondary-button"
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
              {t('extra.blackAreaFill.generate')}
            </button>
          )}
        </div>

        {lastResult && !running ? (
          <div className="extra-stats" data-testid="black-fill-stats" style={{ marginTop: 8 }}>
            <div>
              <span>{t('extra.blackAreaFill.statLayers')}</span>
              <strong data-testid="black-fill-stat-layers">{formatNumber(lastResult.decorations.length)}</strong>
            </div>
            <div>
              <span>{t('extra.blackAreaFill.statCoverage')}</span>
              <strong data-testid="black-fill-stat-coverage">{Math.round(lastResult.coveredRatio * 100)}%</strong>
            </div>
            <div>
              <span>{t('extra.blackAreaFill.statOutsideSpill')}</span>
              <strong data-testid="black-fill-stat-spill">{lastResult.outsideSpillPixels} px</strong>
            </div>
            <div>
              <span>{t('extra.blackAreaFill.statNonBlackLeak')}</span>
              <strong data-testid="black-fill-stat-leak">{lastResult.nonBlackLeakPixels} px</strong>
            </div>
          </div>
        ) : null}

        <ExtraWarnings warnings={warningMessages} />
        {error ? <div className="extra-message error">{error}</div> : null}
      </div>

      {snapshots ? (
        <BlackAreaFillPreviewGrid
          snapshots={snapshots}
          championId={championId}
          activeStrategyId={activeStrategyId}
          autoFollowChampion={lockedStrategy === null}
          running={running}
          onSelectStrategy={(strategy) => setLockedStrategy(strategy)}
          onToggleAutoChampion={() => setLockedStrategy(null)}
        />
      ) : null}
    </div>
  );
}
