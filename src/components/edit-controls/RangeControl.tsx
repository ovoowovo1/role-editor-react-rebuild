import { useEffect, useId, useRef, useState } from 'react';
import { isRangeValueKey } from '../../lib/keyboardShortcuts';
import type { RangeControlProps } from './types';

export function RangeControl({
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
  const cancelledRange = useRef(false);
  const cancelNumberOnBlur = useRef(false);
  const [numberDraft, setNumberDraft] = useState<string | null>(null);

  useEffect(() => {
    if (!disabled) return;
    setNumberDraft(null);
    cancelledRange.current = false;
    cancelNumberOnBlur.current = false;
  }, [disabled]);

  const finishRange = () => {
    if (!cancelledRange.current) onCommit();
  };

  return (
    <div className="range-box">
      <span id={labelId} className="range-label">{label}</span>
      <input
        type="range"
        aria-labelledby={labelId}
        data-testid={testId ? `${testId}-range` : undefined}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onFocus={() => { if (!cancelledRange.current) onBegin(); }}
        onPointerDown={(event) => {
          cancelledRange.current = false;
          // Chromium can change the range value before blurring the previous control.
          if (onCancel) event.currentTarget.focus({ preventScroll: true });
          onBegin();
        }}
        onPointerUp={finishRange}
        onPointerCancel={onCancel ? () => {
          cancelledRange.current = true;
          onCancel();
        } : undefined}
        onBlur={finishRange}
        onKeyDown={(event) => {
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
            cancelledRange.current = true;
            onCancel();
            event.currentTarget.blur();
          }
        }}
        onChange={(event) => {
          if (cancelledRange.current) return;
          if (onCancel) onBegin();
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
        onFocus={onBegin}
        onBlur={(event) => {
          const invalidDraft = numberDraft !== null && !Number.isFinite(event.currentTarget.valueAsNumber);
          const cancelled = cancelNumberOnBlur.current || invalidDraft;
          cancelNumberOnBlur.current = false;
          setNumberDraft(null);
          if (cancelled && onCancel) onCancel();
          else onCommit();
        }}
        onChange={(event) => {
          const { value, valueAsNumber } = event.currentTarget;
          setNumberDraft(value);
          if (!Number.isFinite(valueAsNumber)) return;
          if (onCancel) onBegin();
          onChange(valueAsNumber, false);
        }}
        onKeyDown={(event) => {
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
}
