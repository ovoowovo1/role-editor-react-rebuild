// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransformRangePanel } from './TransformRangePanel';

afterEach(cleanup);

describe('TransformRangePanel', () => {
  it('renders all 5 transform controls and emits partial transform patches', () => {
    const onBeginTransient = vi.fn();
    const onCommitTransient = vi.fn();
    const onTransformChange = vi.fn();

    render(
      <TransformRangePanel
        disabled={false}
        editValues={{ rotate: 0, scale: 1, ratio: 1, posX: 0, posY: 0 }}
        positionRange={300}
        selectionScaleMin={0.05}
        selectionScaleMax={5}
        selectionRatioMin={0.1}
        selectionRatioMax={5}
        onBeginTransient={onBeginTransient}
        onCommitTransient={onCommitTransient}
        onTransformChange={onTransformChange}
      />
    );

    fireEvent.change(screen.getByTestId('transform-rotate-range'), { target: { value: '30' } });
    expect(onTransformChange).toHaveBeenCalledWith({ rotate: 30 }, false);

    fireEvent.change(screen.getByTestId('transform-pos-x-range'), { target: { value: '12.5' } });
    expect(onTransformChange).toHaveBeenCalledWith({ posX: 12.5 }, false);
  });
});
