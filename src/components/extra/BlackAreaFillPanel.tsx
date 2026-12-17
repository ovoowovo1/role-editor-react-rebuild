import type { InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import { decorationsBelow } from '../../lib/conversion/black-fill-v2/backdrop';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { t } from '../../i18n';
import {
  DEFAULT_BLACK_AREA_FILL_OPTIONS,
  type BlackAreaFillDraft,
  type BlackAreaFillStagePreview,
  type BlackAreaFillZone
} from '../../types/blackAreaFill';
import type {
  PinEdgeMode,
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode
} from '../../types/pinOutline';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import { loadDecorationsAtlasRgba } from '../../lib/conversion/decorationRaster';
import { validateDumpInsideTarget } from '../../lib/conversion/blackAreaFillGeometry';
import type { BlackFillV2Progress, BlackFillV2Result } from '../../lib/conversion/black-fill-v2/types';
import { startBlackFillV2, type FillSession } from '../../lib/conversion/blackAreaFillWorkerClient';
import { clamp } from '../../lib/math';
import { BlackAreaFillPreview, FillStats } from './BlackAreaFillPreviewGrid';
import { ExtraWarnings } from './ExtraActionStatus';
import { formatNumber } from './extraPanelModels';
import {
  PinEdgeModeButtons,
  PinStageModeButtons,
  canReplaceExistingGroup,
  usePinEdgeSelection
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

const EDGE_MODES: readonly PinEdgeMode[] = ['line', 'curve'];

export function BlackAreaFillPanel({
  decoOptions,
  role,
  insertDraftSettings,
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
  const [preferredLayerCount, setPreferredLayerCount] = useState(DEFAULT_BLACK_AREA_FILL_OPTIONS.preferredLayerCount);
  const [syncStagePreview, setSyncStagePreview] = useState(true);
  const [strictLimit, setStrictLimit] = useState(false);
  const [groupName, setGroupName] = useState(() => t('extra.blackAreaFill.defaultGroupName'));
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<BlackFillV2Progress | null>(null);
  const [lastResult, setLastResult] = useState<BlackFillV2Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const session = useRef<FillSession | null>(null);
  const generation = useRef(0);
  const replaceExistingRef = useRef(false);
  const onPreviewChangeRef = useRef(onPreviewChange);
  onPreviewChangeRef.current = onPreviewChange;

  const activeDecorations = progress?.best?.decorations;
  const activeBestCount = activeDecorations?.length ?? 0;
  useEffect(() => () => {
    generation.current++;
    session.current?.cancel();
    session.current = null;
    onPreviewChangeRef.current?.(null);
  }, []);

  useEffect(() => {
    onPreviewChangeRef.current?.(running && syncStagePreview && activeDecorations?.length ? {
      decorations: activeDecorations,
      hideGroupId: replaceExistingRef.current ? lastGroupId : null
    } : null);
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
  const canReplaceExisting = canReplaceExistingGroup(lastGroupId, role);

  const patchActiveZoneDraft = (nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
    const nextDraft: BlackAreaFillDraft = activeZone === 'target'
      ? { ...draft, target: nextZoneDraft }
      : { ...draft, dump: nextZoneDraft };
    onDraftChange(nextDraft, options);
  };

  const {
    activeEdgeIndex,
    activeEdgeStartPin,
    activeEdgeConfig,
    updateActiveEdge
  } = usePinEdgeSelection(activeDraft, patchActiveZoneDraft);

  const finish = () => {
    generation.current++;
    session.current?.cancel();
    session.current = null;
    setRunning(false);
    setProgress(null);
    onPreviewChangeRef.current?.(null);
  };

  const handleCancel = () => {
    finish();
    onStatus(t('status.blackAreaFillCancelled'));
  };

  const fail = (message: string | null) => {
    finish();
    const text = message ? t('status.blackAreaFillFailed', { message }) : t('status.blackAreaFillEmpty');
    setError(text);
    onStatus(text);
  };

  const handleStopAndApply = () => {
    const result = session.current?.stopAndApply();
    if (!result) return;
    finish();
    try {
      const { count, groupId } = onReplaceGroupBatch(
        replaceExistingRef.current ? lastGroupId : null,
        result.decorations,
        groupName.trim() || t('extra.blackAreaFill.defaultGroupName')
      );
      if (groupId) onLastGroupIdChange(groupId);
      setLastResult(result);
      onStatus(t('status.blackAreaFillGenerated', { count, coverage: Math.floor(result.coveredRatio * 1000) / 10 }));
    } catch (err) {
      fail(String(err));
    }
  };

  const runGenerate = async (replaceExisting: boolean) => {
    if (!canGenerate) return;
    const id = ++generation.current;
    replaceExistingRef.current = replaceExisting;
    setRunning(true);
    setLastResult(null);
    setProgress(null);
    setError(null);
    try {
      const atlas = await loadDecorationsAtlasRgba();
      if (id !== generation.current) return;
      session.current = startBlackFillV2({
        draft, parts: decoOptions, atlas,
        underlay: decorationsBelow(role, insertDraftSettings, replaceExisting ? lastGroupId : null),
        options: { blackThreshold, targetCoverage: targetCoveragePercent / 100, preferredLayerCount,
          maxLayerCount: strictLimit && targetCoveragePercent !== 100 ? preferredLayerCount : undefined,
          positionRange: role.positionRange ?? DEFAULT_POSITION_RANGE }
      }, update => {
        if (id === generation.current) setProgress(update);
      }, message => {
        if (id === generation.current) fail(message);
      });
    } catch (err) {
      if (id === generation.current) fail(String(err));
    }
  };

  const warningMessages = lastResult && lastResult.coveredRatio < targetCoveragePercent / 100
    ? [t('extra.blackAreaFill.warning.partialCoverage', { coverage: Math.floor(lastResult.coveredRatio * 1000) / 10 })]
    : [];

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
        <PinStageModeButtons
          mode={mode}
          testIdPrefix="black-fill-mode"
          disabled={running}
          onModeChange={onModeChange}
        />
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
          <PinEdgeModeButtons
            edgeModes={EDGE_MODES}
            activeMode={activeEdgeConfig.mode}
            disabled={running}
            onSelectMode={(em) => updateActiveEdge({ mode: em })}
          />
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

        <label className="extra-field" htmlFor={`${idPrefix}-preferred-layers`}>
          <span>{t('extra.blackAreaFill.preferredLayerCount')}: {preferredLayerCount}</span>
          <input
            id={`${idPrefix}-preferred-layers`}
            type="range"
            data-testid="black-fill-preferred-layers"
            min={10}
            max={120}
            step={5}
            disabled={running || targetCoveragePercent === 100}
            value={preferredLayerCount}
            onChange={(event) => setPreferredLayerCount(Number(event.target.value))}
          />
          <small>{targetCoveragePercent === 100
            ? t('extra.blackAreaFill.exactHint')
            : strictLimit ? t('extra.blackAreaFill.limitHint') : t('extra.blackAreaFill.budgetHint')}</small>
        </label>
        {targetCoveragePercent !== 100 && <label>
          <input type="checkbox" data-testid="black-fill-strict-limit" checked={strictLimit}
            disabled={running} onChange={event=>setStrictLimit(event.target.checked)} />
          {t('extra.blackAreaFill.strictLimit')}
        </label>}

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
                className="secondary-button"
                data-testid="black-fill-cancel"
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

        {lastResult && !running && <FillStats result={lastResult} />}
        <ExtraWarnings warnings={warningMessages} />
        {error ? <div className="extra-message error">{error}</div> : null}
      </div>

      {running && progress && <BlackAreaFillPreview progress={progress} />}
    </div>
  );
}
