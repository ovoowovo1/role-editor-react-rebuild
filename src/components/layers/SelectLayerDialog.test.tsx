// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SelectLayerDialog } from './SelectLayerDialog';

afterEach(cleanup);

describe('SelectLayerDialog', () => {
  it('parses valid number ranges and reports errors for invalid or out-of-range inputs', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    render(
      <SelectLayerDialog
        open
        selectableLayerNumbers={[
          { number: 1, id: 'd1' },
          { number: 2, id: 'd2' },
          { number: 3, id: 'd3' }
        ]}
        onConfirm={onConfirm}
        onClose={onClose}
      />
    );

    const input = screen.getByRole('textbox');
    const buttons = screen.getAllByRole('button');
    const confirmBtn = buttons[buttons.length - 1];

    fireEvent.change(input, { target: { value: '99' } });
    fireEvent.click(confirmBtn);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '1-2, 3' } });
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith(['d1', 'd2', 'd3']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
