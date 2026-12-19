import { useId, useMemo } from 'react';
import { t } from '../../i18n';
import type {
  PinEdgeConfig,
  PinEdgeMode,
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode
} from '../../types/pinOutline';
import type { RoleDocument } from '../../types/role';
import {
  DEFAULT_PIN_FORMULA,
  PIN_OUTLINE_FORMULA_PRESETS
} from '../../lib/conversion/pinOutlineFormula';
import { defaultCurveControlPoint, getEdgeConfig } from '../../lib/conversion/pinOutlineGeometry';
import { round } from '../../lib/math';

export const PIN_INTERACTION_MODES: readonly PinOutlineInteractionMode[] = ['add', 'edit', 'off'];

export function canReplaceExistingGroup(lastGroupId: string | null, role: RoleDocument): boolean {
  return Boolean(lastGroupId && (role.groups ?? []).some((group) => group.id === lastGroupId));
}

export function usePinEdgeSelection(
  draft: PinOutlineDraft,
  onDraftChange: (nextDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions) => void,
  options?: { defaultFormula?: string }
) {
  const edgeCount = draft.pins.length >= 3
    ? draft.pins.length
    : draft.pins.length === 2
      ? 1
      : 0;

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

  const updateActiveEdge = (patch: Partial<PinEdgeConfig>) => {
    if (!activeEdgeStartPin || !activeEdgeEndPin || !activeEdgeConfig) return;
    const nextConfig: PinEdgeConfig = { ...activeEdgeConfig, ...patch };
    if (
      nextConfig.mode === 'curve' &&
      (!Number.isFinite(nextConfig.controlX) || !Number.isFinite(nextConfig.controlY))
    ) {
      const mid = defaultCurveControlPoint(activeEdgeStartPin, activeEdgeEndPin);
      nextConfig.controlX = round(mid.x, 2);
      nextConfig.controlY = round(mid.y, 2);
    }
    if (nextConfig.mode === 'formula' && !nextConfig.formula && options?.defaultFormula) {
      nextConfig.formula = options.defaultFormula;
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

  return {
    edgeCount,
    activeEdgeIndex,
    activeEdgeStartPin,
    activeEdgeEndPin,
    activeEdgeConfig,
    selectEdgeByIndex,
    updateActiveEdge,
    resetActiveCurveControl
  };
}

interface PinStageModeButtonsProps {
  mode: PinOutlineInteractionMode;
  testIdPrefix: string;
  disabled?: boolean;
  includeAriaPressed?: boolean;
  onModeChange(mode: PinOutlineInteractionMode): void;
}

export function PinStageModeButtons({
  mode,
  testIdPrefix,
  disabled = false,
  includeAriaPressed = false,
  onModeChange
}: PinStageModeButtonsProps) {
  return (
    <div className="extra-segmented" role="group" aria-label={t('extra.pinOutline.stageModeLabel')}>
      {PIN_INTERACTION_MODES.map((item) => (
        <button
          key={item}
          type="button"
          className={mode === item ? 'selected' : ''}
          aria-pressed={includeAriaPressed ? mode === item : undefined}
          data-testid={`${testIdPrefix}-${item}`}
          disabled={disabled}
          onClick={() => onModeChange(item)}
        >
          {t(`extra.pinOutline.mode.${item}` as never)}
        </button>
      ))}
    </div>
  );
}

interface PinEdgeModeButtonsProps {
  edgeModes: readonly PinEdgeMode[];
  activeMode: PinEdgeMode;
  disabled?: boolean;
  includeAriaPressed?: boolean;
  onSelectMode(mode: PinEdgeMode): void;
}

export function PinEdgeModeButtons({
  edgeModes,
  activeMode,
  disabled = false,
  includeAriaPressed = false,
  onSelectMode
}: PinEdgeModeButtonsProps) {
  return (
    <div className="extra-segmented" role="group" aria-label={t('extra.pinOutline.edgeModeLabel')}>
      {edgeModes.map((edgeMode) => (
        <button
          key={edgeMode}
          type="button"
          className={activeMode === edgeMode ? 'selected' : ''}
          aria-pressed={includeAriaPressed ? activeMode === edgeMode : undefined}
          disabled={disabled}
          onClick={() => onSelectMode(edgeMode)}
        >
          {t(`extra.pinOutline.edgeMode.${edgeMode}` as never)}
        </button>
      ))}
    </div>
  );
}

const DEFAULT_EDGE_MODES: readonly PinEdgeMode[] = ['line', 'curve', 'formula'];

export interface PinEdgeEditorSectionProps {
  draft: PinOutlineDraft;
  edgeErrors: Readonly<Record<string, string>>;
  edgeSelectTestId: string;
  disabled?: boolean;
  onDraftChange(nextDraft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
}

export function PinEdgeEditorSection({
  draft,
  edgeErrors,
  edgeSelectTestId,
  disabled = false,
  onDraftChange
}: PinEdgeEditorSectionProps) {
  const idPrefix = useId();
  const {
    edgeCount,
    activeEdgeIndex,
    activeEdgeStartPin,
    activeEdgeEndPin,
    activeEdgeConfig,
    selectEdgeByIndex,
    updateActiveEdge,
    resetActiveCurveControl
  } = usePinEdgeSelection(draft, onDraftChange, { defaultFormula: DEFAULT_PIN_FORMULA });

  if (edgeCount === 0 || !activeEdgeStartPin || !activeEdgeEndPin || !activeEdgeConfig) {
    return null;
  }

  const activeEdgeError = edgeErrors[activeEdgeStartPin.id];
  const edgeSelectId = `${idPrefix}-edge-select`;
  const formulaId = `${idPrefix}-formula`;
  const formulaHintId = `${idPrefix}-formula-hint`;
  const formulaErrorId = `${idPrefix}-formula-error`;

  return (
    <div className="extra-section pin-outline-compact-block">
      <div className="pin-outline-row">
        <label htmlFor={edgeSelectId}>
          <strong>{t('extra.pinOutline.edgeTitle')}</strong>
        </label>
        <select
          id={edgeSelectId}
          className="pin-outline-edge-select"
          data-testid={edgeSelectTestId}
          disabled={disabled}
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

      <PinEdgeModeButtons
        edgeModes={DEFAULT_EDGE_MODES}
        activeMode={activeEdgeConfig.mode}
        disabled={disabled}
        includeAriaPressed
        onSelectMode={(edgeMode) => updateActiveEdge({ mode: edgeMode })}
      />

      {activeEdgeConfig.mode === 'curve' ? (
        <div className="pin-outline-curve-controls">
          <div className="pin-outline-xy-row">
            <label>
              <span>{t('extra.pinOutline.controlX')}</span>
              <input
                type="number"
                step={0.5}
                disabled={disabled}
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
                disabled={disabled}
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
          <button
            type="button"
            className="primary-button subtle"
            disabled={disabled}
            onClick={resetActiveCurveControl}
          >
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
              disabled={disabled}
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
                disabled={disabled}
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
  );
}
