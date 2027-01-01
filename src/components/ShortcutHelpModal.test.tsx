// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getShortcutItems, ShortcutHelpModal } from './ShortcutHelpModal';

afterEach(cleanup);

describe('ShortcutHelpModal', () => {
  it('renders nothing when closed', () => {
    render(<ShortcutHelpModal open={false} onClose={vi.fn()} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders all shortcut rows when open and calls onClose', () => {
    const onClose = vi.fn();
    render(<ShortcutHelpModal open onClose={onClose} />);

    const items = getShortcutItems();
    expect(items.length).toBeGreaterThan(10);
    for (const item of items) {
      expect(screen.getByText(item.description)).toBeInTheDocument();
    }

    const closeBtn = screen.getByRole('button');
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
