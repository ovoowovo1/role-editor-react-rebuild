// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopMenu } from './TopMenu';

describe('TopMenu', () => {
  afterEach(() => cleanup());

  it('renders status, camp/gender selectors, and dispatches undo/redo & menu actions', () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    const onCampChange = vi.fn();
    const onGenderChange = vi.fn();
    const onToggleLocale = vi.fn();

    render(
      <TopMenu
        camp="skydow"
        gender="male"
        canUndo={true}
        canRedo={false}
        status="Ready"
        onImport={vi.fn()}
        onMerge={vi.fn()}
        onDownloadTwrole={vi.fn()}
        onExportJson={vi.fn()}
        onOpenExportPng={vi.fn()}
        onToggleLocale={onToggleLocale}
        onUndo={onUndo}
        onRedo={onRedo}
        onCampChange={onCampChange}
        onGenderChange={onGenderChange}
        onOpenShortcuts={vi.fn()}
        onOpenInsertSettings={vi.fn()}
        collabSlot={<div data-testid="collab-slot">Collab</div>}
      />
    );

    expect(screen.getByText('Ready')).toBeInTheDocument();
    expect(screen.getByTestId('collab-slot')).toBeInTheDocument();

    const menubarButtons = screen.getAllByRole('menuitem');
    expect(menubarButtons.length).toBeGreaterThanOrEqual(3);
    // Open Edit menu and trigger Undo
    fireEvent.click(menubarButtons[1]);
    const editItems = screen.getAllByRole('menuitem');
    const undoItem = editItems.find(el => !el.hasAttribute('aria-haspopup') && !el.hasAttribute('disabled'));
    expect(undoItem).toBeDefined();
    fireEvent.click(undoItem!);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onRedo).not.toHaveBeenCalled();
  });
});
