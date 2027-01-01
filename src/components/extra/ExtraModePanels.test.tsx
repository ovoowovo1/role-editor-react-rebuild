// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrushFillPanel, ExtraModeSwitch, ImageImportPanel } from './ExtraModePanels';

afterEach(cleanup);

describe('ExtraModePanels', () => {
  it('switches tool mode, renders dropzone, and toggles brush fill controls', () => {
    const onChange = vi.fn();
    const onActiveChange = vi.fn();
    const onClear = vi.fn();

    render(
      <>
        <ExtraModeSwitch toolMode="image" onChange={onChange} />
        <ImageImportPanel file={null} visiblePreview={null} onAcceptFile={vi.fn()} />
        <BrushFillPanel active={false} hasBrushRange pointCount={5} onActiveChange={onActiveChange} onClear={onClear} />
      </>
    );

    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[1]); // switch to brush
    expect(onChange).toHaveBeenCalledWith('brush');

    fireEvent.click(buttons[buttons.length - 2]); // start brush draw
    expect(onActiveChange).toHaveBeenCalledWith(true);

    fireEvent.click(buttons[buttons.length - 1]); // clear brush
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
