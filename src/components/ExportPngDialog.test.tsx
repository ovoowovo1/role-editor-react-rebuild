// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExportPngDialog } from './ExportPngDialog';

afterEach(cleanup);

describe('ExportPngDialog', () => {
  it('submits default options and supports changing mode, scale, background, and trim', () => {
    const onExport = vi.fn();
    const onClose = vi.fn();
    render(<ExportPngDialog open onExport={onExport} onClose={onClose} />);

    expect(screen.getByTestId('export-png-trim-checkbox')).toBeChecked();

    fireEvent.change(screen.getByTestId('export-png-scale-select'), { target: { value: '4' } });
    fireEvent.click(screen.getByTestId('export-png-trim-checkbox'));
    fireEvent.click(screen.getByTestId('export-png-submit-button'));

    expect(onExport).toHaveBeenCalledWith({
      mode: 'single',
      scale: 4,
      background: 'transparent',
      trimTransparent: false
    });
  });

  it('hides trim checkbox in showcase mode and displays solo notice when active', () => {
    render(<ExportPngDialog open isSoloActive onExport={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('export-png-solo-notice')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('export-png-mode-select'), { target: { value: 'showcase' } });
    expect(screen.queryByTestId('export-png-trim-checkbox')).not.toBeInTheDocument();
  });

  it('disables controls and blocks export while exporting', () => {
    const onExport = vi.fn();
    render(<ExportPngDialog open exporting onExport={onExport} onClose={vi.fn()} />);

    expect(screen.getByTestId('export-png-submit-button')).toBeDisabled();
    fireEvent.click(screen.getByTestId('export-png-submit-button'));
    expect(onExport).not.toHaveBeenCalled();
  });
});
