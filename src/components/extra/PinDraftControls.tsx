import { useMemo } from 'react';
import { t } from '../../i18n';
import type {
  PinEdgeConfig,
  PinEdgeMode,
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode
} from '../../types/pinOutline';
import type { RoleDocument } from '../../types/role';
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
