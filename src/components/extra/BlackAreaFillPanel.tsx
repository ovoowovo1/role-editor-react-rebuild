import { updateActiveZoneDraft } from '../editor-shell/pinDraftGeometry';
import { useId } from 'react';
import { t, useLocale } from '../../i18n';
import type { InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import {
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
import { BlackAreaFillPreview, FillStats } from './BlackAreaFillPreviewGrid';
import { BlackAreaFillSettingsForm } from './BlackAreaFillSettingsForm';
import { BlackAreaFillZoneEditor } from './BlackAreaFillZoneEditor';
import { ExtraWarnings } from './ExtraActionStatus';
import { formatNumber } from './extraPanelModels';
import { PinEdgeEditorSection } from './PinDraftControls';
import { useBlackAreaFillSession } from './useBlackAreaFillSession';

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
  useLocale();
  const idPrefix = useId();
  const session = useBlackAreaFillSession({
    decoOptions,
    role,
    insertDraftSettings,
    draft,
    blackGroupId,
    onLastGroupIdChange,
    onPreviewChange,
    onReplaceGroupBatch,
    onStatus
  });

  const {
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
  } = session;

  const activeZone = draft.activeZone;
  const activeDumpDraft = dumpDrafts[activeDumpIndex];
  const activeDraft: PinOutlineDraft = activeZone === 'target' ? draft.target : activeDumpDraft;
  const activeDumpResult = containment.dumpResults[activeDumpIndex];

  const patchActiveZoneDraft = (nextZoneDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => {
    onDraftChange(updateActiveZoneDraft(draft, nextZoneDraft), options);
  };

  const whiteStats = whiteCamp ? (running ? progress?.best : lastResult)?.verification : undefined;
  const warningMessages =
    lastResult && lastResult.coveredRatio < settings.targetCoveragePercent / 100
      ? [t('extra.blackAreaFill.warning.partialCoverage', { coverage: Math.floor(lastResult.coveredRatio * 1000) / 10 })]
      : [];

  return (
    <div className="pin-outline-panel" data-testid="black-area-fill-panel">
      <BlackAreaFillZoneEditor
        camp={camp}
        useWhite={useWhite}
        whiteCamp={whiteCamp}
        running={running}
        mode={mode}
        draft={draft}
        dumpDrafts={dumpDrafts}
        activeDumpIndex={activeDumpIndex}
        activeDraft={activeDraft}
        containment={containment}
        onUseWhiteChange={handleUseWhiteChange}
        onModeChange={onModeChange}
        onDraftChange={onDraftChange}
        onActiveZoneChange={onActiveZoneChange}
        onDeleteSelectedPin={onDeleteSelectedPin}
        onClearZone={onClearZone}
        onAddDumpZone={onAddDumpZone}
        onSelectDumpZone={onSelectDumpZone}
        onRemoveDumpZone={onRemoveDumpZone}
        onClearAll={onClearAll}
      />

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

      <BlackAreaFillSettingsForm
        idPrefix={idPrefix}
        whiteCamp={whiteCamp}
        running={running}
        settings={settings}
      />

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
                (!whiteCamp && sessionMode === 'compact' && (progress?.best?.coveredRatio ?? 0) >= settings.targetCoveragePercent / 100)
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
                {whiteCamp || resumeSnapshot.coveredRatio < settings.targetCoveragePercent / 100 ? (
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

      {whiteStats?.fullCovered !== undefined && whiteStats.total > 0 && (
        <p className="pin-outline-hint">
          {t('extra.whiteFill.royalCoverage', {
            reachable: ((100 * whiteStats.covered) / whiteStats.total).toFixed(3),
            full: ((100 * whiteStats.fullCovered) / (whiteStats.total + (whiteStats.excludedBoundary ?? 0))).toFixed(3),
            excluded: whiteStats.excludedBoundary ?? 0
          })}
        </p>
      )}
      {running && whiteCamp && progress?.precision?.thirdGpu && (
        <p role="status" className="pin-outline-hint">
          {progress.precision.thirdDevice && <strong>{t(`extra.whiteFill.gpu.${progress.precision.thirdDevice}`)} · </strong>}
          {!!progress.precision.whiteSearch?.round && (
            <span>{t('extra.whiteFill.gpu.round', { count: progress.precision.whiteSearch.round })} · </span>
          )}
          {t(`extra.whiteFill.gpu.${progress.precision.thirdGpu}`)}
        </p>
      )}
      {running && progress && <BlackAreaFillPreview progress={progress} />}
    </div>
  );
}
