// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RangeControl } from './RangeControl';

afterEach(cleanup);

describe('RangeControl', () => {
  it('emits begin, change, commit on slider interaction and supports cancel on Escape', () => {
    const onBegin = vi.fn();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const onChange = vi.fn();

    render(
      <RangeControl
        label="Rotate"
        testId="rotate"
        value={10}
        min={-180}
        max={180}
        step={1}
        disabled={false}
        onBegin={onBegin}
        onCommit={onCommit}
        onCancel={onCancel}
        onChange={onChange}
      />
    );

    const slider = screen.getByTestId('rotate-range');
    fireEvent.pointerDown(slider);
    expect(onBegin).toHaveBeenCalled();

    fireEvent.change(slider, { target: { value: '45' } });
    expect(onChange).toHaveBeenCalledWith(45, false);

    fireEvent.pointerUp(slider);
    expect(onCommit).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(slider);
    fireEvent.keyDown(slider, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
