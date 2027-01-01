// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExtraActionBar, ExtraProgressView, ExtraStatsView, ExtraWarnings } from './ExtraActionStatus';

afterEach(cleanup);

describe('ExtraActionStatus', () => {
  it('renders image and brush action bars and invokes callbacks', () => {
    const onConvert = vi.fn();
    const onInsert = vi.fn();
    const onBrushFill = vi.fn();

    const { rerender } = render(
      <ExtraActionBar
        toolMode="image"
        canConvert
        converting={false}
        canInsert
        inserted={false}
        canBrushFill={false}
        brushFilling={false}
        onConvert={onConvert}
        onInsert={onInsert}
        onBrushFill={onBrushFill}
      />
    );

    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    expect(onConvert).toHaveBeenCalledTimes(1);
    expect(onInsert).toHaveBeenCalledTimes(1);

    rerender(
      <ExtraActionBar
        toolMode="brush"
        canConvert={false}
        converting={false}
        canInsert={false}
        inserted={false}
        canBrushFill
        brushFilling={false}
        onConvert={onConvert}
        onInsert={onInsert}
        onBrushFill={onBrushFill}
      />
    );

    fireEvent.click(screen.getByRole('button'));
    expect(onBrushFill).toHaveBeenCalledTimes(1);
  });

  it('renders progress, stats, and warnings when present', () => {
    render(
      <>
        <ExtraProgressView active progress={{ stage: 'pixels', done: 5, total: 10 }} />
        <ExtraStatsView items={[{ label: 'Layers', value: '42' }]} />
        <ExtraWarnings warnings={['High layer count']} />
      </>
    );

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('High layer count')).toBeInTheDocument();
  });
});
