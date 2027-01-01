import type { MouseEvent as ReactMouseEvent } from 'react';
import { t } from '../../i18n';

interface LayerViewActionButtonsProps {
  soloTestId?: string;
  lockTestId: string;
  visibilityTestId: string;
  visibilityTitle: string;
  isVisible: boolean;
  isSoloed?: boolean;
  isEffectiveSolo?: boolean;
  isLocked: boolean;
  isInheritedLock?: boolean;
  lockTitle: string;
  onToggleSolo?(): void;
  onToggleLock?(): void;
  onToggleVisibility(): void;
}

export function LayerViewActionButtons({
  soloTestId,
  lockTestId,
  visibilityTestId,
  visibilityTitle,
  isVisible,
  isSoloed = false,
  isEffectiveSolo = false,
  isLocked,
  isInheritedLock = false,
  lockTitle,
  onToggleSolo,
  onToggleLock,
  onToggleVisibility
}: LayerViewActionButtonsProps) {
  const soloLabel = isSoloed ? t('layer.unsolo') : t('layer.solo');
  return (
    <>
      {soloTestId ? (
        <button
          className={`layer-icon-button layer-solo-button ${isSoloed ? 'active' : isEffectiveSolo ? 'effective' : ''}`}
          type="button"
          data-testid={soloTestId}
          aria-pressed={isSoloed}
          aria-label={soloLabel}
          title={soloLabel}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onToggleSolo?.();
          }}
        >
          <span className="material-icons" aria-hidden="true">
            {isSoloed || isEffectiveSolo ? 'center_focus_strong' : 'center_focus_weak'}
          </span>
        </button>
      ) : null}
      <button
        className={`layer-icon-button layer-lock-button ${isLocked ? 'active' : ''} ${isInheritedLock ? 'inherited' : ''}`}
        type="button"
        data-testid={lockTestId}
        aria-pressed={isLocked}
        aria-label={lockTitle}
        disabled={isInheritedLock}
        title={lockTitle}
        onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          onToggleLock?.();
        }}
      >
        <span className="material-icons" aria-hidden="true">
          {isLocked ? 'lock' : 'lock_open'}
        </span>
      </button>
      <button
        className="layer-icon-button"
        type="button"
        data-testid={visibilityTestId}
        aria-pressed={!isVisible}
        aria-label={visibilityTitle}
        title={visibilityTitle}
        onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          if (event.altKey && onToggleSolo) {
            onToggleSolo();
            return;
          }
          onToggleVisibility();
        }}
      >
        {isVisible ? '◉' : '○'}
      </button>
    </>
  );
}
