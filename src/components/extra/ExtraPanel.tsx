import { useCallback, useEffect, useState } from 'react';
import { t } from '../../i18n';
import { preloadAutoCreateMseChartCanvas } from '../auto-create/AutoCreateMseChart';
import { AutoCreateTwrolePanelContent } from '../auto-create/AutoCreateTwrolePanel';
import {
  ExtraActionBar,
  ExtraProgressView,
  ExtraStatsView,
  ExtraWarnings
} from './ExtraActionStatus';
import { ExtraConversionSettings } from './ExtraConversionSettings';
import { BrushFillPanel, ExtraModeSwitch, ImageImportPanel } from './ExtraModePanels';
import { EMPTY_PIN_OUTLINE_DRAFT } from '../../types/pinOutline';
import { EMPTY_BLACK_AREA_FILL_DRAFT } from '../../types/blackAreaFill';
import { BlackAreaFillPanel } from './BlackAreaFillPanel';
import { PinOutlinePanel } from './PinOutlinePanel';
import { ReferenceImagePanel } from './ReferenceImagePanel';
import { formatNumber } from './extraPanelModels';
import { useExtraPanelController, type ExtraPanelProps } from './useExtraPanelController';

type ExtraPanelToolTab = 'standard' | 'autoCreate';
type ExtraEntry = 'chooser' | 'referenceImage' | 'imageToTwrole' | 'pinOutline' | 'blackAreaFill';

const toolTabs: ExtraPanelToolTab[] = ['standard', 'autoCreate'];
const ENTRY_TITLE_KEYS: Record<Exclude<ExtraEntry, 'chooser'>, string> = {
  referenceImage: 'extra.entry.referenceImage',
  imageToTwrole: 'extra.entry.imageToTwrole',
  pinOutline: 'extra.entry.pinOutline',
  blackAreaFill: 'extra.entry.blackAreaFill'
};

export function ExtraPanel({
  decoOptions,
  role,
  insertDraftSettings,
  brushFillActive,
  brushFillBrushSize,
  brushFillMask,
  onBrushFillActiveChange,
  onBrushFillBrushSizeChange,
  onBrushFillClear,
  pinOutlineMode = 'off',
  pinOutlineDraft = EMPTY_PIN_OUTLINE_DRAFT,
  pinOutlineLastGroupId = null,
  onPinOutlineModeChange,
  onPinOutlineDraftChange,
  onPinOutlineDeleteSelected,
  onPinOutlineClear,
  onPinOutlineLastGroupIdChange,
  blackAreaFillMode = 'off',
  blackAreaFillDraft = EMPTY_BLACK_AREA_FILL_DRAFT,
  blackAreaFillLastGroupId = null,
  onBlackAreaFillModeChange,
  onBlackAreaFillDraftChange,
  onBlackAreaFillActiveZoneChange,
  onBlackAreaFillDeleteSelected,
  onBlackAreaFillClearZone,
  onBlackAreaFillAddDumpZone,
  onBlackAreaFillSelectDumpZone,
  onBlackAreaFillRemoveDumpZone,
  onBlackAreaFillClearAll,
  onBlackAreaFillLastGroupIdChange,
  onBlackAreaFillPreviewChange,
  onInsert,
  onReplaceGroupBatch,
  onStatus,
  onAddReferenceImage
}: ExtraPanelProps) {
  const [entry, setEntry] = useState<ExtraEntry>('chooser');
  const [toolTab, setToolTab] = useState<ExtraPanelToolTab>('standard');
  const controller = useExtraPanelController({
    decoOptions,
    role,
    insertDraftSettings,
    brushFillActive,
    brushFillBrushSize,
    brushFillMask,
    onBrushFillActiveChange,
    onBrushFillBrushSizeChange,
    onBrushFillClear,
    onInsert,
    onStatus,
    onAddReferenceImage
  });

  useEffect(() => {
    if (toolTab !== 'standard' && brushFillActive) {
      onBrushFillActiveChange(false);
    }
  }, [brushFillActive, onBrushFillActiveChange, toolTab]);

  useEffect(() => {
    if (entry !== 'pinOutline' && pinOutlineMode !== 'off') {
      onPinOutlineModeChange?.('off');
    }
    if (entry !== 'blackAreaFill' && blackAreaFillMode !== 'off') {
      onBlackAreaFillModeChange?.('off');
    }
  }, [blackAreaFillMode, entry, onBlackAreaFillModeChange, onPinOutlineModeChange, pinOutlineMode]);

  useEffect(() => () => {
    onPinOutlineModeChange?.('off');
    onBlackAreaFillModeChange?.('off');
  }, [onBlackAreaFillModeChange, onPinOutlineModeChange]);

  const enterPinOutline = useCallback(() => {
    setEntry('pinOutline');
    onPinOutlineModeChange?.('add');
  }, [onPinOutlineModeChange]);

  const enterBlackAreaFill = useCallback(() => {
    setEntry('blackAreaFill');
    onBlackAreaFillModeChange?.('add');
  }, [onBlackAreaFillModeChange]);

  const leaveToChooser = useCallback(() => {
    onPinOutlineModeChange?.('off');
    onBlackAreaFillModeChange?.('off');
    onBrushFillActiveChange(false);
    setEntry('chooser');
  }, [onBlackAreaFillModeChange, onBrushFillActiveChange, onPinOutlineModeChange]);

  const changeToolTab = useCallback(
    (nextToolTab: ExtraPanelToolTab) => {
      setToolTab(nextToolTab);
      if (nextToolTab === 'autoCreate') {
        preloadAutoCreateMseChartCanvas();
      }
      if (nextToolTab !== 'standard') {
        onBrushFillActiveChange(false);
      }
    },
    [onBrushFillActiveChange]
  );

  return (
    <section className="choice-list extra-panel" aria-label={t('extra.title')}>
      <header className="choice-list-header extra-panel-header">
        {entry === 'chooser' ? (
          <strong>{t('extra.title')}</strong>
        ) : (
          <div className="extra-panel-header-title">
            <button
              type="button"
              className="extra-panel-back"
              data-testid="extra-entry-back"
              aria-label={t('extra.entry.back')}
              title={t('extra.entry.back')}
              onClick={leaveToChooser}
            >
              <span aria-hidden="true">←</span>
            </button>
            <strong>{t(ENTRY_TITLE_KEYS[entry])}</strong>
          </div>
        )}
        <span>{t('extra.sourceCount', { count: formatNumber(decoOptions.length) })}</span>
      </header>

      <div className="extra-scroll">
        {entry === 'chooser' ? (
          <div className="extra-entry-chooser" data-testid="extra-entry-chooser">
            <div className="extra-section extra-section-first">
              <strong>{t('extra.entry.prompt')}</strong>
            </div>
            <div className="extra-actions extra-entry-actions">
              <button
                type="button"
                className="primary-button"
                data-testid="extra-entry-reference-image-button"
                onClick={() => setEntry('referenceImage')}
              >
                {t('extra.entry.referenceImage')}
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="extra-entry-image-to-twrole-button"
                onClick={() => setEntry('imageToTwrole')}
              >
                {t('extra.entry.imageToTwrole')}
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="extra-entry-pin-outline-button"
                onClick={enterPinOutline}
              >
                {t('extra.entry.pinOutline')}
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="extra-entry-black-area-fill-button"
                onClick={enterBlackAreaFill}
              >
                {t('extra.entry.blackAreaFill')}
              </button>
            </div>
          </div>
        ) : entry === 'referenceImage' ? (
          <div id="extra-panel-reference-image" role="region" aria-label={t('extra.entry.referenceImage')}>
            <ReferenceImagePanel onAddReferenceImage={onAddReferenceImage ?? (async () => undefined)} />
          </div>
        ) : entry === 'pinOutline' ? (
          <div id="extra-panel-pin-outline" role="region" aria-label={t('extra.entry.pinOutline')}>
            <PinOutlinePanel
              decoOptions={decoOptions}
              role={role}
              mode={pinOutlineMode}
              draft={pinOutlineDraft}
              lastGroupId={pinOutlineLastGroupId}
              onModeChange={(next) => onPinOutlineModeChange?.(next)}
              onDraftChange={(next, opts) => onPinOutlineDraftChange?.(next, opts)}
              onDeleteSelectedPin={() => onPinOutlineDeleteSelected?.()}
              onClearDraft={() => onPinOutlineClear?.()}
              onLastGroupIdChange={(id) => onPinOutlineLastGroupIdChange?.(id)}
              onReplaceGroupBatch={
                onReplaceGroupBatch ??
                ((_replaceId, decorations, name) => ({ count: onInsert(decorations, name), groupId: null }))
              }
              onStatus={onStatus}
            />
          </div>
        ) : entry === 'blackAreaFill' ? (
          <div id="extra-panel-black-area-fill" role="region" aria-label={t('extra.entry.blackAreaFill')}>
            <BlackAreaFillPanel
              insertDraftSettings={insertDraftSettings}
              decoOptions={decoOptions}
              role={role}
              mode={blackAreaFillMode}
              draft={blackAreaFillDraft}
              lastGroupId={blackAreaFillLastGroupId}
              onModeChange={(next) => onBlackAreaFillModeChange?.(next)}
              onDraftChange={(next, opts) => onBlackAreaFillDraftChange?.(next, opts)}
              onActiveZoneChange={(zone) => onBlackAreaFillActiveZoneChange?.(zone)}
              onDeleteSelectedPin={() => onBlackAreaFillDeleteSelected?.()}
              onClearZone={(zone) => onBlackAreaFillClearZone?.(zone)}
              onAddDumpZone={onBlackAreaFillAddDumpZone}
              onSelectDumpZone={onBlackAreaFillSelectDumpZone}
              onRemoveDumpZone={onBlackAreaFillRemoveDumpZone}
              onClearAll={() => onBlackAreaFillClearAll?.()}
              onLastGroupIdChange={(id) => onBlackAreaFillLastGroupIdChange?.(id)}
              onPreviewChange={(preview) => onBlackAreaFillPreviewChange?.(preview)}
              onReplaceGroupBatch={
                onReplaceGroupBatch ??
                ((_replaceId, decorations, name) => ({ count: onInsert(decorations, name), groupId: null }))
              }
              onStatus={onStatus}
            />
          </div>
        ) : (
          <div id="extra-panel-image-to-twrole" role="region" aria-label={t('extra.entry.imageToTwrole')}>
            <div className="extra-section extra-section-first extra-tool-tabs">
              <div className="extra-segmented extra-tool-tab-list" role="tablist" aria-label={t('extra.method.label')}>
                {toolTabs.map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    className={toolTab === tab ? 'selected' : ''}
                    aria-selected={toolTab === tab}
                    aria-controls={`extra-panel-${tab}`}
                    id={`extra-tool-tab-${tab}`}
                    onFocus={tab === 'autoCreate' ? preloadAutoCreateMseChartCanvas : undefined}
                    onClick={() => changeToolTab(tab)}
                  >
                    {tab === 'standard' ? t('extra.method.standard') : t('extra.method.autoCreate')}
                  </button>
                ))}
              </div>
            </div>

            {toolTab === 'autoCreate' ? (
              <div
                id="extra-panel-autoCreate"
                role="tabpanel"
                aria-labelledby="extra-tool-tab-autoCreate"
              >
                <AutoCreateTwrolePanelContent
                  decoOptions={decoOptions}
                  role={role}
                  insertDraftSettings={insertDraftSettings}
                  onInsert={onInsert}
                  onStatus={onStatus}
                />
              </div>
            ) : (
              <div id="extra-panel-standard" role="tabpanel" aria-labelledby="extra-tool-tab-standard">
                <ExtraModeSwitch toolMode={controller.toolMode} onChange={controller.setToolMode} />

                {controller.toolMode === 'image' ? (
                  <ImageImportPanel file={controller.file} visiblePreview={controller.visiblePreview} onAcceptFile={controller.acceptFile} />
                ) : (
                  <BrushFillPanel
                    active={brushFillActive}
                    hasBrushRange={controller.hasBrushRange}
                    pointCount={brushFillMask.points.length}
                    onActiveChange={onBrushFillActiveChange}
                    onClear={controller.clearBrushRange}
                  />
                )}

                <ExtraConversionSettings
                  toolMode={controller.toolMode}
                  quality={controller.quality}
                  options={controller.options}
                  brushFillBrushSize={brushFillBrushSize}
                  brushSourceMode={controller.brushSourceMode}
                  brushColor={controller.brushColor}
                  brushDecoId={controller.brushDecoId}
                  decoOptions={decoOptions}
                  onPreset={controller.setPreset}
                  onPatchOptions={controller.patchOptions}
                  onBrushFillBrushSizeChange={onBrushFillBrushSizeChange}
                  onBrushSourceModeChange={controller.changeBrushSourceMode}
                  onBrushColorChange={controller.changeBrushColor}
                  onBrushDecoIdChange={controller.changeBrushDecoId}
                />

                <ExtraActionBar
                  toolMode={controller.toolMode}
                  canConvert={controller.canConvert}
                  converting={controller.converting}
                  canInsert={controller.canInsert}
                  inserted={controller.inserted}
                  canBrushFill={controller.canBrushFill}
                  brushFilling={controller.brushFilling}
                  onConvert={controller.convert}
                  onInsert={controller.insert}
                  onBrushFill={controller.fillBrushRange}
                />

                <ExtraProgressView progress={controller.progress} active={controller.converting} />
                <ExtraStatsView items={controller.toolMode === 'image' ? controller.summary : controller.brushSummary} />

                <label className="extra-group-name">
                  <span>{t('extra.groupName')}</span>
                  <input value={controller.groupName} onChange={(event) => controller.setGroupName(event.target.value)} />
                </label>

                <ExtraWarnings warnings={controller.toolMode === 'image' ? controller.resultWarnings : controller.brushResultWarnings} />
                {controller.error ? <div className="extra-message error">{controller.error}</div> : null}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
