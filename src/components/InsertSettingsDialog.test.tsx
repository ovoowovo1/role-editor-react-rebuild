// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InsertDraftSettings } from '../hooks/useRoleEditor';
import { InsertSettingsDialog } from './InsertSettingsDialog';

afterEach(cleanup);

const baseSettings: InsertDraftSettings = {
  placement: 'top',
  index: '1',
  scopes: {
    palette: true,
    copy: true,
    mergeBatch: false
  }
};

describe('InsertSettingsDialog', () => {
  it('validates after_index integer input and saves updated draft', () => {
    const onChange = vi.fn();
    const onClose = vi.fn();
    render(<InsertSettingsDialog open settings={baseSettings} onChange={onChange} onClose={onClose} />);

    const radios = screen.getAllByRole('radio');
    fireEvent.click(radios[2]); // after_index

    const indexInput = screen.getByRole('spinbutton');
    expect(indexInput).not.toBeDisabled();

    fireEvent.change(indexInput, { target: { value: '0' } });
    const buttons = screen.getAllByRole('button');
    const saveButton = buttons[buttons.length - 1];
    expect(saveButton).toBeDisabled();
    expect(indexInput).toHaveAttribute('aria-invalid', 'true');

    fireEvent.change(indexInput, { target: { value: '3' } });
    expect(saveButton).not.toBeDisabled();

    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[2]); // toggle mergeBatch

    fireEvent.click(saveButton);
    expect(onChange).toHaveBeenCalledWith({
      placement: 'after_index',
      index: '3',
      scopes: { palette: true, copy: true, mergeBatch: true }
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
