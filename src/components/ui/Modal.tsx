import {
  useEffect,
  useId,
  useRef,
  type ReactNode,
  type RefObject
} from 'react';

type FocusableElement = HTMLElement & { focus(options?: FocusOptions): void };

export type ModalSize = 'small' | 'medium' | 'large';

interface ModalProps {
  open: boolean;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  onClose(): void;
  closeLabel: string;
  className?: string;
  contentClassName?: string;
  footer?: ReactNode;
  headerActions?: ReactNode;
  initialFocusRef?: RefObject<FocusableElement | null>;
  showCloseButton?: boolean;
  dismissDisabled?: boolean;
  size?: ModalSize;
  titleId?: string;
  testId?: string;
}

function isOutsideDialog(clientX: number, clientY: number, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect();
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
}

export function Modal({
  open,
  title,
  subtitle,
  children,
  onClose,
  closeLabel,
  className = '',
  contentClassName = '',
  footer,
  headerActions,
  initialFocusRef,
  showCloseButton = true,
  dismissDisabled = false,
  size = 'medium',
  titleId,
  testId
}: ModalProps) {
  const generatedTitleId = useId();
  const generatedSubtitleId = useId();
  const resolvedTitleId = titleId ?? generatedTitleId;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const ignoreCloseEventsRef = useRef(0);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    ignoreCloseEventsRef.current = 0;

    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement as FocusableElement
      : null;

    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }
    const focusTarget = initialFocusRef?.current ?? closeButtonRef.current;
    const timer = focusTarget
      ? window.setTimeout(() => focusTarget.focus({ preventScroll: true }), 0)
      : null;

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      if (dialog.open) {
        if (dialog.isConnected) {
          ignoreCloseEventsRef.current += 1;
        }
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
      if (previouslyFocused && previouslyFocused.isConnected && previouslyFocused !== document.body) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [initialFocusRef, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open || dismissDisabled) return;
    if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const handlePointerDown = (event: PointerEvent) => {
      pressedOutside = isOutsideDialog(event.clientX, event.clientY, dialog);
    };
    const handlePointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutsideDialog(event.clientX, event.clientY, dialog)) {
        onClose();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', handlePointerDown);
    dialog.addEventListener('pointerup', handlePointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', handlePointerDown);
      dialog.removeEventListener('pointerup', handlePointerUp);
    };
  }, [dismissDisabled, onClose, open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      data-testid={testId}
      className={`modal modal--${size} ${className}`.trim()}
      aria-labelledby={resolvedTitleId}
      aria-describedby={subtitle ? generatedSubtitleId : undefined}
      {...({ closedby: dismissDisabled ? 'none' : 'any' } as Record<string, string>)}
      onCancel={(event) => {
        event.preventDefault();
        if (!dismissDisabled) onClose();
      }}
      onClose={(event) => {
        if (ignoreCloseEventsRef.current > 0) {
          ignoreCloseEventsRef.current -= 1;
          return;
        }
        if (open && !event.currentTarget.open) {
          if (dismissDisabled) {
            if (typeof event.currentTarget.showModal === 'function') {
              event.currentTarget.showModal();
            } else {
              event.currentTarget.setAttribute('open', '');
            }
            return;
          }
          onClose();
        }
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        event.nativeEvent.stopPropagation();
      }}
    >
      <header className="modal-header">
        <div className="modal-heading">
          <strong id={resolvedTitleId}>{title}</strong>
          {subtitle ? <span id={generatedSubtitleId}>{subtitle}</span> : null}
        </div>
        <div className="modal-header-actions">
          {headerActions}
          {showCloseButton ? (
            <button
              ref={closeButtonRef}
              type="button"
              className="button button--secondary modal-close"
              disabled={dismissDisabled}
              onClick={onClose}
            >
              {closeLabel}
            </button>
          ) : null}
        </div>
      </header>

      <div className={`modal-content ${contentClassName}`.trim()}>{children}</div>
      {footer ? <footer className="modal-footer">{footer}</footer> : null}
    </dialog>
  );
}
