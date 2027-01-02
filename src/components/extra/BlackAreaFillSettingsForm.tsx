import type { ReactNode } from 'react';
import { t } from '../../i18n';
import { clamp } from '../../lib/math';
import type { useBlackAreaFillSession } from './useBlackAreaFillSession';

type BlackAreaFillSettingsState = ReturnType<typeof useBlackAreaFillSession>['settings'];

interface BlackAreaFillSettingsFormProps {
  idPrefix: string;
  whiteCamp: 'third' | 'royal' | undefined;
  running: boolean;
  settings: BlackAreaFillSettingsState;
}

export function BlackAreaFillSettingsForm({ idPrefix, whiteCamp, running, settings }: BlackAreaFillSettingsFormProps) {
  const {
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
  } = settings;

  const swatchLevel = whiteCamp ? 255 - blackThreshold : blackThreshold;

  return (
    <div className="extra-section pin-outline-compact-block">
      <div className="pin-outline-row">
        <strong>{t(whiteCamp ? 'extra.whiteFill.settingsTitle' : 'extra.blackAreaFill.settingsTitle')}</strong>
      </div>

      <RangeSliderField
        id={`${idPrefix}-threshold`}
        label={t(whiteCamp ? 'extra.whiteFill.blackThreshold' : 'extra.blackAreaFill.blackThreshold')}
        valueDisplay={
          <strong className="black-fill-threshold-value">
            {blackThreshold}
            <span
              aria-hidden="true"
              className="black-fill-threshold-swatch"
              style={{ backgroundColor: `rgb(${swatchLevel}, ${swatchLevel}, ${swatchLevel})` }}
            />
          </strong>
        }
        min={4}
        max={64}
        step={1}
        disabled={running}
        value={blackThreshold}
        onChange={value => setBlackThreshold(clamp(value, 4, 64))}
      />

      <RangeSliderField
        id={`${idPrefix}-target-coverage`}
        testId="black-fill-target-coverage"
        label={t('extra.blackAreaFill.targetCoverage')}
        valueDisplay={<strong>{targetCoveragePercent}%</strong>}
        min={90}
        max={100}
        step={1}
        disabled={running}
        value={targetCoveragePercent}
        onChange={value => setTargetCoveragePercent(clamp(value, 90, 100))}
      />

      <RangeSliderField
        id={`${idPrefix}-min-scale`}
        testId="black-fill-min-scale"
        label={t('extra.blackAreaFill.minDecoScale')}
        valueDisplay={<strong>{minDecoScale.toFixed(3)}</strong>}
        min={0.001}
        max={0.2}
        step={0.001}
        disabled={running}
        value={minDecoScale}
        onChange={value => setMinDecoScale(clamp(value, 0.001, 0.2))}
        hint={t('extra.blackAreaFill.minDecoScaleHint')}
      />

      <RangeSliderField
        id={`${idPrefix}-max-leak`}
        testId="black-fill-max-leak"
        label={t('extra.blackAreaFill.maxLeakPercent')}
        valueDisplay={<strong>{maxLeakPercent.toFixed(2)}%</strong>}
        min={0}
        max={1}
        step={0.01}
        disabled={running}
        value={maxLeakPercent}
        onChange={value => setMaxLeakPercent(clamp(value, 0, 1))}
        hint={t('extra.blackAreaFill.maxLeakPercentHint')}
      />

      {!whiteCamp && (
        <>
          <div className="pin-outline-row">
            <label htmlFor={`${idPrefix}-stall-minutes`}>{t('extra.blackAreaFill.stallCompactMinutes')}</label>
            <input
              id={`${idPrefix}-stall-minutes`}
              data-testid="black-fill-stall-minutes"
              className="black-fill-number-input"
              type="number"
              min={0}
              max={60}
              step={1}
              disabled={running}
              value={stallCompactMinutes}
              onChange={e => setStallCompactMinutes(clamp(Math.floor(Number(e.target.value) || 0), 0, 60))}
            />
          </div>
          <p className="pin-outline-hint">{t('extra.blackAreaFill.stallCompactMinutesHint')}</p>
        </>
      )}

      <div className="pin-outline-row">
        <label htmlFor={`${idPrefix}-compact-drop`}>{t('extra.blackAreaFill.compactMaxDropPercent')}</label>
        <input
          id={`${idPrefix}-compact-drop`}
          data-testid="black-fill-compact-drop"
          className="black-fill-number-input"
          type="number"
          min={0}
          max={0.5}
          step={0.01}
          value={compactMaxDropPercent}
          onChange={e => {
            const raw = Number(e.target.value);
            handleCompactMaxDropPercentChange(Number.isFinite(raw) ? clamp(raw, 0, 0.5) : 0);
          }}
        />
      </div>
      <p className="pin-outline-hint">{t('extra.blackAreaFill.compactMaxDropPercentHint')}</p>

      {whiteCamp ? (
        <div className="pin-outline-slider">
          <div className="pin-outline-row">
            <label htmlFor={`${idPrefix}-white-cap`}>{t('extra.whiteFill.cap')}</label>
            <input
              id={`${idPrefix}-white-cap`}
              className="black-fill-number-input-wide"
              type="number"
              min={1}
              step={1}
              data-testid="white-fill-limit"
              disabled={running || whiteUnlimited}
              value={whiteUnlimited ? '' : whiteLimit}
              placeholder={whiteUnlimited ? '∞' : '500'}
              aria-invalid={!validWhiteCap}
              onChange={event => setWhiteLimit(event.target.value)}
            />
          </div>
          <label className="black-fill-checkbox">
            <input
              type="checkbox"
              data-testid="white-fill-unlimited-budget"
              checked={whiteUnlimited}
              disabled={running}
              onChange={event => setWhiteUnlimited(event.target.checked)}
            />
            <span>{t('extra.blackAreaFill.unlimited')}</span>
          </label>
          {whiteCamp === 'third' && (
            <label className="black-fill-checkbox">
              <input type="checkbox" checked={concentrateCyan} disabled={running} onChange={event => setConcentrateCyan(event.target.checked)} />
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
              className="black-fill-number-input-wide"
              type="number"
              min={1}
              step={1}
              data-testid="black-fill-preferred-layers"
              disabled={running}
              value={unlimitedBudget ? '' : preferredLayerCount}
              placeholder={unlimitedBudget ? '∞' : undefined}
              onChange={event => {
                const val = event.target.value;
                if (val === '') {
                  setUnlimitedBudget(true);
                } else {
                  const count = Number(val);
                  if (!Number.isFinite(count)) return;
                  setUnlimitedBudget(false);
                  setPreferredLayerCount(Math.max(1, Math.floor(count)));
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
              onChange={event => setUnlimitedBudget(event.target.checked)}
            />
            <span>{t('extra.blackAreaFill.unlimited')}</span>
          </label>
          <p className="pin-outline-hint">
            {unlimitedBudget ? t('extra.blackAreaFill.unlimitedHint') : strictLimit ? t('extra.blackAreaFill.limitHint') : t('extra.blackAreaFill.budgetHint')}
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
                onChange={event => setStrictLimit(event.target.checked)}
              />
              <span>{t('extra.blackAreaFill.strictLimit')}</span>
            </label>
          ) : null}

          {!whiteCamp ? (
            <div className="black-fill-advanced-group">
              <AdvancedNumberField
                id={`${idPrefix}-gap-rounds`}
                field="gapPatchRounds"
                running={running}
                min={1}
                max={30}
                step={1}
                value={gapPatchRounds}
                onChange={setGapPatchRounds}
              />
              <AdvancedNumberField
                id={`${idPrefix}-gap-samples`}
                field="gapPatchSamples"
                running={running}
                min={1}
                max={600}
                step={10}
                value={gapPatchSamples}
                onChange={setGapPatchSamples}
              />
              <AdvancedNumberField
                id={`${idPrefix}-gap-materials`}
                field="gapPatchMaterials"
                running={running}
                min={1}
                max={30}
                step={1}
                value={gapPatchMaterials}
                onChange={setGapPatchMaterials}
              />
              <AdvancedNumberField
                id={`${idPrefix}-beam-width`}
                field="beamWidth"
                running={running}
                min={1}
                max={8}
                step={1}
                value={beamWidth}
                onChange={setBeamWidth}
              />
              <AdvancedNumberField
                id={`${idPrefix}-beam-candidates`}
                field="beamCandidates"
                running={running}
                min={1}
                max={8}
                step={1}
                value={beamCandidates}
                onChange={setBeamCandidates}
              />
              <AdvancedNumberField
                id={`${idPrefix}-refine-res`}
                field="refineResolution"
                running={running}
                min={120}
                max={300}
                step={10}
                value={refineResolution}
                onChange={setRefineResolution}
              />
            </div>
          ) : null}

          <div className="pin-outline-row">
            <label htmlFor={`${idPrefix}-min-gain`}>{t('extra.blackAreaFill.minLayerGain')}</label>
            <input
              id={`${idPrefix}-min-gain`}
              data-testid="black-fill-min-gain"
              className="black-fill-number-input"
              type="number"
              min={0}
              max={4096}
              step={32}
              disabled={running}
              value={minLayerGainCells}
              onChange={e => setMinLayerGainCells(clamp(Math.floor(Number(e.target.value) || 0), 0, 4096))}
            />
          </div>
          <p className="pin-outline-hint">{t('extra.blackAreaFill.minLayerGainHint')}</p>

          <label className="black-fill-checkbox">
            <input type="checkbox" data-testid="black-fill-sync-stage" checked={syncStagePreview} onChange={e => setSyncStagePreview(e.target.checked)} />
            <span>{t('extra.blackAreaFill.syncStagePreview')}</span>
          </label>

          <label className="extra-group-name" htmlFor={`${idPrefix}-group-name`}>
            <span>{t('extra.groupName')}</span>
            <input id={`${idPrefix}-group-name`} disabled={running} value={groupName} onChange={e => setGroupName(e.target.value)} />
          </label>
        </div>
      </details>
    </div>
  );
}

function AdvancedNumberField({
  id,
  field,
  running,
  min,
  max,
  step,
  value,
  onChange
}: {
  id: string;
  field: 'gapPatchRounds' | 'gapPatchSamples' | 'gapPatchMaterials' | 'beamWidth' | 'beamCandidates' | 'refineResolution';
  running: boolean;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange(value: number): void;
}) {
  return (
    <div>
      <div className="pin-outline-row">
        <label htmlFor={id}>{t(`extra.blackAreaFill.${field}`)}</label>
        <input
          id={id}
          className="black-fill-number-input"
          type="number"
          min={min}
          max={max}
          step={step}
          disabled={running}
          value={value}
          onChange={event => {
            const next = event.target.valueAsNumber;
            onChange(Number.isFinite(next) ? Math.max(min, Math.floor(next)) : min);
          }}
        />
      </div>
      <p className="pin-outline-hint">
        {t(`extra.blackAreaFill.${field}Hint`)}
        {value > max ? t(`extra.blackAreaFill.${field}Warn`) : ''}
      </p>
    </div>
  );
}

function RangeSliderField({
  id,
  testId,
  label,
  valueDisplay,
  min,
  max,
  step,
  disabled,
  value,
  onChange,
  hint
}: {
  id: string;
  testId?: string;
  label: string;
  valueDisplay: ReactNode;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  value: number;
  onChange(value: number): void;
  hint?: string;
}) {
  return (
    <div className="pin-outline-slider">
      <div className="pin-outline-row">
        <label htmlFor={id}>{label}</label>
        {valueDisplay}
      </div>
      <input
        id={id}
        data-testid={testId}
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={value}
        onChange={e => onChange(Number(e.target.value))}
      />
      {hint ? <p className="pin-outline-hint">{hint}</p> : null}
    </div>
  );
}
