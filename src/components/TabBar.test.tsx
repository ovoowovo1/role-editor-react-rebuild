// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOP_BAR_MODES } from '../constants/tabs';
import { TabBar } from './TabBar';

describe('TabBar', () => {
  afterEach(() => cleanup());

  it('renders all top-bar tabs with aria-selected and handles click & keyboard navigation', () => {
    const onChange = vi.fn();
    render(<TabBar value={TOP_BAR_MODES[0]} onChange={onChange} />);

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(TOP_BAR_MODES.length);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1]).toHaveAttribute('aria-selected', 'false');

    fireEvent.click(tabs[1]);
    expect(onChange).toHaveBeenCalledWith(TOP_BAR_MODES[1]);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith(TOP_BAR_MODES[1]);

    fireEvent.keyDown(tablist, { key: 'End' });
    expect(onChange).toHaveBeenCalledWith(TOP_BAR_MODES[TOP_BAR_MODES.length - 1]);
  });
});
