// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import { canReplaceExistingGroup, PinStageModeButtons } from './PinDraftControls';

afterEach(cleanup);

describe('PinDraftControls', () => {
  it('renders stage mode buttons and triggers onModeChange', () => {
    const onModeChange = vi.fn();
    render(<PinStageModeButtons mode="add" testIdPrefix="pin-mode" includeAriaPressed onModeChange={onModeChange} />);

    expect(screen.getByTestId('pin-mode-add')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('pin-mode-edit'));
    expect(onModeChange).toHaveBeenCalledWith('edit');
  });

  it('checks whether lastGroupId exists in role groups', () => {
    const role = { ...createDefaultRole(), groups: [{ id: 'g1', name: 'Outline', members: [], visible: true }] };
    expect(canReplaceExistingGroup('g1', role)).toBe(true);
    expect(canReplaceExistingGroup('missing', role)).toBe(false);
    expect(canReplaceExistingGroup(null, role)).toBe(false);
  });
});
