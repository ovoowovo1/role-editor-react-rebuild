import { useId, useMemo, useState } from 'react';
import { t } from '../../i18n';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import type {
  PinEdgeMode,
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode,
  PinOutlinePrecision
} from '../../types/pinOutline';
import {
  DEFAULT_PIN_FORMULA,
  PIN_OUTLINE_FORMULA_PRESETS
} from '../../lib/conversion/pinOutlineFormula';
import {
  defaultCurveControlPoint,
  getEdgeConfig,
  samplePinOutlineBoundary
} from '../../lib/conversion/pinOutlineGeometry';
import {
  DEFAULT_CIVIL_PIN_MATERIAL_CODE,
  PIN_OUTLINE_CURATED_LIST,
  resolvePinOutlineMaterial
} from '../../lib/conversion/pinOutlineMaterials';
import {
  generatePinOutlineDecos,
  type PinOutlineConversionResult
} from '../../lib/conversion/pinOutlineToDeco';
import { clamp, round } from '../../lib/math';
import { AssetPreview } from '../AssetPreview';
import { ExtraWarnings } from './ExtraActionStatus';
import { formatNumber } from './extraPanelModels';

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

const INTERACTION_MODES: readonly PinOutlineInteractionMode[] = ['add', 'edit', 'off'];
const EDGE_MODES: readonly PinEdgeMode[] = ['line', 'curve', 'formula'];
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
  const canReplaceExisting = Boolean(
    lastGroupId && (role.groups ?? []).some((group) => group.id === lastGroupId)
  );

  const edgeCount = draft.pins.length >= 3 ? draft.pins.length : draft.pins.length === 2 ? 1 : 0;
  const activeEdgeIndex = useMemo(() => {
    if (edgeCount === 0) return -1;
    if (draft.selectedEdgePinId) {
      const idx = draft.pins.findIndex((pin) => pin.id === draft.selectedEdgePinId);
      if (idx >= 0 && idx < edgeCount) return idx;
    }
    return 0;
  }, [draft.pins, draft.selectedEdgePinId, edgeCount]);

  const activeEdgeStartPin = activeEdgeIndex >= 0 ? draft.pins[activeEdgeIndex] : null;
  const activeEdgeEndPin = activeEdgeIndex >= 0 ? draft.pins[(activeEdgeIndex + 1) % draft.pins.length] : null;
  const activeEdgeConfig = activeEdgeStartPin ? getEdgeConfig(draft, activeEdgeStartPin.id) : null;
  const activeEdgeError = activeEdgeStartPin ? sampled.edgeErrors[activeEdgeStartPin.id] : undefined;

  const selectEdgeByIndex = (nextIdx: number) => {
    if (edgeCount <= 0) return;
    const wrapped = ((nextIdx % edgeCount) + edgeCount) % edgeCount;
    const pin = draft.pins[wrapped];
    if (!pin) return;
    onDraftChange(
      {
        ...draft,
        selectedPinId: pin.id,
        selectedEdgePinId: pin.id
      },
      { recordHistory: false }
    );
  };

  const updateActiveEdge = (patch: Partial<NonNullable<typeof activeEdgeConfig>>) => {
    if (!activeEdgeStartPin || !activeEdgeEndPin || !activeEdgeConfig) return;
    const nextConfig = { ...activeEdgeConfig, ...patch };
    if (nextConfig.mode === 'curve' && (!Number.isFinite(nextConfig.controlX) || !Number.isFinite(nextConfig.controlY))) {
      const mid = defaultCurveControlPoint(activeEdgeStartPin, activeEdgeEndPin);
      nextConfig.controlX = round(mid.x, 2);
      nextConfig.controlY = round(mid.y, 2);
    }
    if (nextConfig.mode === 'formula' && !nextConfig.formula) {
      nextConfig.formula = DEFAULT_PIN_FORMULA;
    }
    onDraftChange(
      {
        ...draft,
        selectedEdgePinId: activeEdgeStartPin.id,
        edgesByPinId: {
          ...draft.edgesByPinId,
          [activeEdgeStartPin.id]: nextConfig
        }
      },
      { recordHistory: true }
    );
  };

  const resetActiveCurveControl = () => {
    if (!activeEdgeStartPin || !activeEdgeEndPin) return;
    const mid = defaultCurveControlPoint(activeEdgeStartPin, activeEdgeEndPin);
    updateActiveEdge({ mode: 'curve', controlX: round(mid.x, 2), controlY: round(mid.y, 2) });
  };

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
    () => (lastResult?.warnings ?? []).map((item) => t(item.key, item.params)),
    [lastResult]
  );

  const edgeSelectId = `${idPrefix}-edge-select`;
  const thicknessId = `${idPrefix}-thickness`;
  const formulaId = `${idPrefix}-formula`;
  const formulaHintId = `${idPrefix}-formula-hint`;
  const formulaErrorId = `${idPrefix}-formula-error`;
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

        <div className="extra-segmented" role="group" aria-label={t('extra.pinOutline.stageModeLabel')}>
          {INTERACTION_MODES.map((item) => (
            <button
              key={item}
              type="button"
              className={mode === item ? 'selected' : ''}
              aria-pressed={mode === item}
              data-testid={`pin-outline-mode-${item}`}
              onClick={() => onModeChange(item)}
            >
              {t(`extra.pinOutline.mode.${item}`)}
            </button>
          ))}
        </div>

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
      {edgeCount > 0 && activeEdgeStartPin && activeEdgeEndPin && activeEdgeConfig ? (
        <div className="extra-section pin-outline-compact-block">
          <div className="pin-outline-row">
            <label htmlFor={edgeSelectId}>
              <strong>{t('extra.pinOutline.edgeTitle')}</strong>
            </label>
            <select
              id={edgeSelectId}
              className="pin-outline-edge-select"
              data-testid="pin-outline-edge-select"
              value={activeEdgeIndex}
              onChange={(event) => selectEdgeByIndex(Number(event.target.value))}
            >
              {Array.from({ length: edgeCount }, (_, idx) => {
                const startPin = draft.pins[idx];
                const cfg = getEdgeConfig(draft, startPin.id);
                const toIdx = (idx + 1) % draft.pins.length;
                return (
                  <option key={startPin.id} value={idx}>
                    {t('extra.pinOutline.edgeOption', {
                      from: idx + 1,
                      to: toIdx + 1,
                      mode: t(`extra.pinOutline.edgeMode.${cfg.mode}`)
                    })}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="extra-segmented" role="group" aria-label={t('extra.pinOutline.edgeModeLabel')}>
            {EDGE_MODES.map((edgeMode) => (
              <button
                key={edgeMode}
                type="button"
                className={activeEdgeConfig.mode === edgeMode ? 'selected' : ''}
                aria-pressed={activeEdgeConfig.mode === edgeMode}
                onClick={() => updateActiveEdge({ mode: edgeMode })}
              >
                {t(`extra.pinOutline.edgeMode.${edgeMode}`)}
              </button>
            ))}
          </div>

          {activeEdgeConfig.mode === 'curve' ? (
            <div className="pin-outline-curve-controls">
              <div className="pin-outline-xy-row">
                <label>
                  <span>{t('extra.pinOutline.controlX')}</span>
                  <input
                    type="number"
                    step={0.5}
                    value={round(
                      Number.isFinite(activeEdgeConfig.controlX)
                        ? (activeEdgeConfig.controlX as number)
                        : (activeEdgeStartPin.x + activeEdgeEndPin.x) / 2,
                      2
                    )}
                    onChange={(event) => {
                      const val = Number(event.target.value);
                      if (Number.isFinite(val)) updateActiveEdge({ controlX: val });
                    }}
                  />
                </label>
                <label>
                  <span>{t('extra.pinOutline.controlY')}</span>
                  <input
                    type="number"
                    step={0.5}
                    value={round(
                      Number.isFinite(activeEdgeConfig.controlY)
                        ? (activeEdgeConfig.controlY as number)
                        : (activeEdgeStartPin.y + activeEdgeEndPin.y) / 2,
                      2
                    )}
                    onChange={(event) => {
                      const val = Number(event.target.value);
                      if (Number.isFinite(val)) updateActiveEdge({ controlY: val });
                    }}
                  />
                </label>
              </div>
              <button type="button" className="primary-button subtle" onClick={resetActiveCurveControl}>
                {t('extra.pinOutline.resetControl')}
              </button>
            </div>
          ) : null}

          {activeEdgeConfig.mode === 'formula' ? (
            <div className="pin-outline-formula-controls">
              <div className="pin-outline-formula-input">
                <label htmlFor={formulaId}>f(t) =</label>
                <input
                  id={formulaId}
                  type="text"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-invalid={Boolean(activeEdgeError)}
                  aria-describedby={activeEdgeError ? `${formulaHintId} ${formulaErrorId}` : formulaHintId}
                  value={activeEdgeConfig.formula ?? DEFAULT_PIN_FORMULA}
                  placeholder={DEFAULT_PIN_FORMULA}
                  onChange={(event) => updateActiveEdge({ mode: 'formula', formula: event.target.value })}
                />
              </div>
              <div className="pin-outline-preset-chips">
                {PIN_OUTLINE_FORMULA_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="pin-outline-chip"
                    onClick={() => updateActiveEdge({ mode: 'formula', formula: preset.expression })}
                  >
                    {t(preset.labelKey)}
                  </button>
                ))}
              </div>
              <p id={formulaHintId} className="pin-outline-hint">{t('extra.pinOutline.formulaHint')}</p>
              {activeEdgeError ? (
                <div id={formulaErrorId} className="extra-message error" role="alert">{activeEdgeError}</div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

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
