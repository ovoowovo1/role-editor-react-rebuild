import { type KeyboardEvent as ReactKeyboardEvent, useMemo, useRef } from 'react';
import { t } from '../i18n';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL, getActorBodyAnimationOptions } from '../lib/runtime/actorBodyAnimation';
import { Modal } from './ui/Modal';

interface WeaponAnimationModalProps {
  open: boolean;
  value: string;
  onChange(value: string): void;
  onClose(): void;
}

function formatFrameRange(startFrame: number, endFrame: number): string {
  return startFrame === endFrame ? String(startFrame) : `${startFrame}-${endFrame}`;
}

export function WeaponAnimationModal({ open, value, onChange, onClose }: WeaponAnimationModalProps) {
  const options = useMemo(() => getActorBodyAnimationOptions(), []);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectValue = (nextValue: string) => {
    onChange(nextValue);
    onClose();
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!options.length) return;
    const currentIndex = optionRefs.current.findIndex(el => el === document.activeElement);
    let nextIndex = -1;
    if (event.key === 'ArrowDown') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % options.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex < 0 ? options.length - 1 : (currentIndex - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = options.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      optionRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('weapon.title')}
      subtitle={value}
      closeLabel={t('weapon.close')}
      size="large"
      className="weapon-modal"
      contentClassName="weapon-modal-content"
      titleId="weapon-modal-title"
      headerActions={
        <button type="button" className="button button--secondary" onClick={() => selectValue(DEFAULT_ACTOR_BODY_ANIMATION_LABEL)}>
          {t('weapon.default')}
        </button>
      }
    >
      <div className="weapon-animation-list" role="listbox" aria-label={t('weapon.sequences')} onKeyDown={handleListKeyDown}>
        {options.map((option, index) => {
          const selected = option.label === value;
          return (
            <button
              key={option.label}
              ref={el => {
                optionRefs.current[index] = el;
              }}
              type="button"
              role="option"
              aria-selected={selected}
              className={`weapon-animation-option ${selected ? 'selected' : ''}`}
              onClick={() => selectValue(option.label)}
            >
              <span>{option.label}</span>
              <small>{formatFrameRange(option.startFrame, option.endFrame)}</small>
            </button>
          );
        })}
        {options.length === 0 ? <p className="weapon-animation-empty">{t('weapon.noSequences')}</p> : null}
      </div>
    </Modal>
  );
}
