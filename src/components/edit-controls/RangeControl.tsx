import { memo, useEffect, useId, useRef, useState } from 'react';
import { isRangeValueKey } from '../../lib/keyboardShortcuts';
import type { RangeControlProps } from './types';

export const RangeControl = memo(function RangeControl({
  label,
  testId,
  value,
  min,
  max,
  step,
  disabled,
  hint,
  numberMin = min,
  numberMax = max,
  onBegin,
  onCommit,
  onCancel,
  onChange
}: RangeControlProps) {
  const labelId = useId();
  const inputMin = numberMin === null ? undefined : numberMin;
  const inputMax = numberMax === null ? undefined : numberMax;
  const activeSessionRef = useRef(false);
  const cancelledRange = useRef(false);
  const cancelNumberOnBlur = useRef(false);
  const onCommitRef = useRef(onCommit);
  const onCancelRef = useRef(onCancel);
  onCommitRef.current = onCommit;
  onCancelRef.current = onCancel;
  const [numberDraft, setNumberDraft] = useState<string | null>(null);

  useEffect(() => {
    if (!disabled) return;
    const hadActiveSession = activeSessionRef.current;
    const shouldCancel = cancelledRange.current || cancelNumberOnBlur.current;
    activeSessionRef.current = false;
    setNumberDraft(null);
    cancelledRange.current = false;
    cancelNumberOnBlur.current = false;
    if (hadActiveSession) {
      if (shouldCancel && onCancelRef.current) onCancelRef.current();
      else onCommitRef.current();
    }
  }, [disabled]);

  useEffect(
    () => () => {
      if (!activeSessionRef.current) return;
      const shouldCancel = cancelledRange.current || cancelNumberOnBlur.current;
      activeSessionRef.current = false;
      if (shouldCancel && onCancelRef.current) onCancelRef.current();
      else onCommitRef.current();
    },
    []
  );

  const beginSession = () => {
    activeSessionRef.current = true;
    onBegin();
  };

  const finishRange = () => {
    const hadSession = activeSessionRef.current;
    activeSessionRef.current = false;
    if (hadSession && !cancelledRange.current) onCommit();
  };

  return (
    <div className="range-box">
      <span id={labelId} className="range-label">
        {label}
      </span>
      <input
        type="range"
        aria-labelledby={labelId}
        data-testid={testId ? `${testId}-range` : undefined}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onFocus={() => {
          if (!cancelledRange.current) beginSession();
        }}
        onPointerDown={event => {
          cancelledRange.current = false;
          // Chromium can change the range value before blurring the previous control.
          if (onCancel) event.currentTarget.focus({ preventScroll: true });
          beginSession();
        }}
        onPointerUp={finishRange}
        onPointerCancel={
          onCancel
            ? () => {
                activeSessionRef.current = false;
                cancelledRange.current = true;
                onCancel();
              }
            : undefined
        }
        onBlur={finishRange}
        onKeyDown={event => {
          // Keep native slider increments from triggering the canvas nudge shortcuts.
          if (isRangeValueKey(event.key)) {
            event.stopPropagation();
            event.nativeEvent.stopPropagation();
            cancelledRange.current = false;
          }
          if (event.key === 'Escape' && onCancel) {
            event.preventDefault();
            event.stopPropagation();
            event.nativeEvent.stopPropagation();
            // The browser can keep emitting input from the held pointer after blur.
            activeSessionRef.current = false;
            cancelledRange.current = true;
            onCancel();
            event.currentTarget.blur();
          }
        }}
        onChange={event => {
          if (cancelledRange.current) return;
          if (onCancel) beginSession();
          onChange(Number(event.target.value), false);
        }}
      />
      <input
        className="number-box"
        type="number"
        aria-labelledby={labelId}
        data-testid={testId ? `${testId}-number` : undefined}
        min={inputMin}
        max={inputMax}
        step={step}
        value={numberDraft ?? (Number.isFinite(value) ? value : 0)}
        disabled={disabled}
        onFocus={beginSession}
        onBlur={event => {
          const invalidDraft = numberDraft !== null && !Number.isFinite(event.currentTarget.valueAsNumber);
          const cancelled = cancelNumberOnBlur.current || invalidDraft;
          activeSessionRef.current = false;
          cancelNumberOnBlur.current = false;
          setNumberDraft(null);
          if (cancelled && onCancel) onCancel();
          else onCommit();
        }}
        onChange={event => {
          const { value, valueAsNumber } = event.currentTarget;
          setNumberDraft(value);
          if (!Number.isFinite(valueAsNumber)) return;
          if (onCancel) beginSession();
          onChange(valueAsNumber, false);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape' && onCancel) {
            event.preventDefault();
            event.stopPropagation();
            event.nativeEvent.stopPropagation();
            cancelNumberOnBlur.current = true;
          }
          if (event.key === 'Enter' || event.key === 'Escape') {
            event.currentTarget.blur();
          }
        }}
      />
      {hint ? <span className="range-hint">{hint}</span> : null}
    </div>
  );
});
