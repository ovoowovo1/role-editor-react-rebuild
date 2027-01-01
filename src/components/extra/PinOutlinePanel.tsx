import { useId, useMemo, useState } from 'react';
import { t, useLocale } from '../../i18n';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import type {
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode,
  PinOutlinePrecision
} from '../../types/pinOutline';
import { samplePinOutlineBoundary } from '../../lib/conversion/pinOutlineGeometry';
import {
  DEFAULT_CIVIL_PIN_MATERIAL_CODE,
  PIN_OUTLINE_CURATED_LIST,
  resolvePinOutlineMaterial
} from '../../lib/conversion/pinOutlineMaterials';
import {
  generatePinOutlineDecos,
  type PinOutlineConversionResult
} from '../../lib/conversion/pinOutlineToDeco';
import { clamp } from '../../lib/math';
import { AssetPreview } from '../AssetPreview';
import { ExtraWarnings } from './ExtraActionStatus';
import { formatNumber } from './extraPanelModels';
import {
  PinEdgeEditorSection,
  PinStageModeButtons,
  canReplaceExistingGroup
} from './PinDraftControls';

export interface PinOutlinePanelProps {
  decoOptions: PartOption[];
  role: RoleDocument;
  mode: PinOutlineInteractionMode;
  draft: PinOutlineDraft;
  lastGroupId: string | null;
  onModeChange(mode: PinOutlineInteractionMode): void;
  onDraftChange(draft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
  onDeleteSelectedPin(): void;
  onClearDraft(): void;
  onLastGroupIdChange(groupId: string | null): void;
  onReplaceGroupBatch(
    replaceGroupId: string | null,
    decorations: DecorationLayer[],
    groupName: string
  ): { count: number; groupId: string | null };
  onStatus(message: string): void;
}

const PRECISIONS: readonly PinOutlinePrecision[] = ['coarse', 'balanced', 'fine'];

export function PinOutlinePanel({
  decoOptions,
  role,
  mode,
  draft,
  lastGroupId,
  onModeChange,
  onDraftChange,
  onDeleteSelectedPin,
  onClearDraft,
  onLastGroupIdChange,
  onReplaceGroupBatch,
  onStatus
}: PinOutlinePanelProps) {
  const locale = useLocale();
  const idPrefix = useId();
  const [civilMaterialCode, setCivilMaterialCode] = useState<string>(DEFAULT_CIVIL_PIN_MATERIAL_CODE);
  const [targetThickness, setTargetThickness] = useState(1.2);
  const [precision, setPrecision] = useState<PinOutlinePrecision>('balanced');
  const [maxLayers, setMaxLayers] = useState(200);
  const [groupName, setGroupName] = useState(() => t('extra.pinOutline.defaultGroupName'));
  const [lastResult, setLastResult] = useState<PinOutlineConversionResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const resolvedMaterial = useMemo(
    () => resolvePinOutlineMaterial(role.camp, civilMaterialCode, decoOptions),
    [civilMaterialCode, decoOptions, role.camp]
  );

  const civilChoices = useMemo(() => {
    const byCode = new Map(decoOptions.map((opt) => [opt.code, opt]));
    return PIN_OUTLINE_CURATED_LIST
      .map((spec) => ({ spec, option: byCode.get(spec.code) }))
      .filter((entry): entry is { spec: (typeof PIN_OUTLINE_CURATED_LIST)[number]; option: PartOption } => Boolean(entry.option));
  }, [decoOptions]);

  const sampled = useMemo(() => samplePinOutlineBoundary(draft, 0.8), [draft]);
  const hasFormulaError = Object.keys(sampled.edgeErrors).length > 0;
  const canReplaceExisting = canReplaceExistingGroup(lastGroupId, role);

  const handleClearPins = () => {
    onClearDraft();
    setLastResult(null);
    setError(null);
  };

  const runGenerate = (replaceExisting: boolean) => {
    setError(null);
    if (!resolvedMaterial) {
      setError(t('extra.pinOutline.error.noMaterial'));
      return;
    }
    try {
      const result = generatePinOutlineDecos(draft, resolvedMaterial.spec, resolvedMaterial.option, {
        targetThickness,
        precision,
        maxLayers
      });
      setLastResult(result);
      if (!result.decorations.length) {
        const firstWarn = result.warnings[0];
        setError(firstWarn ? t(firstWarn.key, firstWarn.params) : t('extra.pinOutline.error.empty'));
        return;
      }
      const { count, groupId } = onReplaceGroupBatch(
        replaceExisting && canReplaceExisting ? lastGroupId : null,
        result.decorations,
        groupName.trim() || t('extra.pinOutline.defaultGroupName')
      );
      if (count > 0) {
        onLastGroupIdChange(groupId);
        onStatus(
          replaceExisting && canReplaceExisting
            ? t('extra.pinOutline.status.replaced', { count })
            : t('extra.pinOutline.status.generated', { count })
        );
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';
      if (raw.startsWith('extra.pinOutline.')) {
        setError(t(raw));
      } else {
        setError(raw || t('extra.pinOutline.error.failed'));
      }
    }
  };

  const canGenerate = Boolean(
    resolvedMaterial &&
    draft.pins.length >= 3 &&
    !hasFormulaError &&
    sampled.signedArea >= 1
  );

  const localizedWarnings = useMemo(
    () => {
      void locale;
      return (lastResult?.warnings ?? []).map((item) => t(item.key, item.params));
    },
    [lastResult, locale]
  );

  const thicknessId = `${idPrefix}-thickness`;
  const maxLayersId = `${idPrefix}-max-layers`;
  const groupNameId = `${idPrefix}-group-name`;

  return (
    <div className="pin-outline-panel" data-testid="pin-outline-panel">
      {/* Compact 3-mode stage control bar */}
      <div className="extra-section extra-section-first pin-outline-compact-block">
        <div className="pin-outline-row">
          <strong>{t('extra.pinOutline.pinsTitle')}</strong>
          <span className="pin-outline-badge">{t('extra.pinOutline.pinCount', { count: draft.pins.length })}</span>
        </div>

        <PinStageModeButtons
          mode={mode}
          testIdPrefix="pin-outline-mode"
          includeAriaPressed
          onModeChange={onModeChange}
        />

        <div className="pin-outline-mini-actions">
          <button
            type="button"
            className="primary-button subtle"
            disabled={draft.pins.length === 0}
            onClick={onDeleteSelectedPin}
          >
            {t('extra.pinOutline.deletePin')}
          </button>
          <button
            type="button"
            className="primary-button subtle"
            disabled={draft.pins.length === 0}
            onClick={handleClearPins}
          >
            {t('extra.pinOutline.clearPins')}
          </button>
        </div>

        <details className="pin-outline-disclosure">
          <summary>{t('extra.pinOutline.helpSummary')}</summary>
          <p className="pin-outline-hint">{t('extra.pinOutline.hint')}</p>
        </details>
      </div>

      {/* Selected edge picker & geometry mode (shown once 2+ pins exist) */}
      <PinEdgeEditorSection
        draft={draft}
        edgeErrors={sampled.edgeErrors}
        edgeSelectTestId="pin-outline-edge-select"
        onDraftChange={onDraftChange}
      />

      {/* Compact Material & Core Settings */}
      <div className="extra-section pin-outline-compact-block">
        {resolvedMaterial?.isCivil ? (
          <fieldset className="pin-outline-fieldset">
            <legend className="pin-outline-legend">
              {t('extra.pinOutline.materialTitle')} · {t('extra.pinOutline.materialCivilHint')}
            </legend>
            <div className="pin-outline-material-grid">
              {civilChoices.map(({ spec, option }) => {
                const selected = resolvedMaterial.spec.code === spec.code;
                return (
                  <label key={spec.code} className="pin-outline-material-radio">
                    <input
                      type="radio"
                      name={`${idPrefix}-civil-material`}
                      className="visually-hidden"
                      value={spec.code}
                      checked={selected}
                      onChange={() => setCivilMaterialCode(spec.code)}
                    />
                    <AssetPreview option={option} size={26} />
                    <span>{option.label}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : resolvedMaterial ? (
          <div className="pin-outline-material-locked">
            <AssetPreview option={resolvedMaterial.option} size={28} />
            <div className="pin-outline-material-meta">
              <strong>{resolvedMaterial.option.label}</strong>
              <span>{t('extra.pinOutline.materialLockedHint')}</span>
            </div>
          </div>
        ) : (
          <div className="extra-message error">{t('extra.pinOutline.error.noMaterial')}</div>
        )}

        <div className="pin-outline-slider">
          <div className="pin-outline-row">
            <label htmlFor={thicknessId}>{t('extra.pinOutline.targetThickness')}</label>
            <strong>{targetThickness.toFixed(1)}</strong>
          </div>
          <input
            id={thicknessId}
            type="range"
            min={0.4}
            max={3.5}
            step={0.1}
            value={targetThickness}
            onChange={(event) => setTargetThickness(clamp(Number(event.target.value) || 1.2, 0.4, 3.5))}
          />
        </div>

        <div className="pin-outline-row">
          <span>{t('extra.pinOutline.precision')}</span>
        </div>
        <div className="extra-segmented" role="group" aria-label={t('extra.pinOutline.precision')}>
          {PRECISIONS.map((item) => (
            <button
              key={item}
              type="button"
              className={precision === item ? 'selected' : ''}
              aria-pressed={precision === item}
              onClick={() => setPrecision(item)}
            >
              {t(`extra.pinOutline.precision.${item}`)}
            </button>
          ))}
        </div>

        <details className="pin-outline-disclosure">
          <summary>{t('extra.pinOutline.advancedSummary')}</summary>
          <div className="pin-outline-advanced-fields">
            <label className="extra-group-name" htmlFor={maxLayersId}>
              <span>{t('extra.pinOutline.maxLayers')}</span>
              <input
                id={maxLayersId}
                type="number"
                inputMode="numeric"
                min={10}
                max={2000}
                step={10}
                value={maxLayers}
                onChange={(event) => setMaxLayers(clamp(Math.round(Number(event.target.value) || 200), 10, 2000))}
              />
            </label>
            <label className="extra-group-name" htmlFor={groupNameId}>
              <span>{t('extra.groupName')}</span>
              <input
                id={groupNameId}
                value={groupName}
                onChange={(event) => setGroupName(event.target.value)}
              />
            </label>
          </div>
        </details>
      </div>

      {/* Primary Generate / Replace Actions */}
      <div className="extra-actions">
        <button
          type="button"
          className="primary-button"
          data-testid="pin-outline-generate-button"
          disabled={!canGenerate}
          onClick={() => runGenerate(canReplaceExisting)}
        >
          {canReplaceExisting
            ? t('extra.pinOutline.regenerateReplace')
            : t('extra.pinOutline.generate')}
        </button>
        {canReplaceExisting ? (
          <button
            type="button"
            className="primary-button subtle"
            disabled={!canGenerate}
            onClick={() => runGenerate(false)}
          >
            {t('extra.pinOutline.insertAsNewGroup')}
          </button>
        ) : null}
      </div>

      {/* Compact Single-Line Summary Strip */}
      {lastResult ? (
        <div className="pin-outline-summary-strip" role="status" aria-live="polite">
          <span>
            {t('extra.pinOutline.summaryStrip', {
              layers: formatNumber(lastResult.decorations.length),
              perimeter: lastResult.perimeter,
              coverage: Math.round(lastResult.coveredRatio * 100)
            })}
          </span>
        </div>
      ) : null}

      <ExtraWarnings warnings={localizedWarnings} />
      {error ? <div className="extra-message error" role="alert">{error}</div> : null}
    </div>
  );
}
