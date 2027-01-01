// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerViewActionButtons } from './LayerActionButtons';

afterEach(cleanup);

describe('LayerViewActionButtons', () => {
  it('triggers solo, lock, visibility, and Alt+click solo callbacks', () => {
    const onToggleSolo = vi.fn();
    const onToggleLock = vi.fn();
    const onToggleVisibility = vi.fn();

    render(
      <LayerViewActionButtons
        soloTestId="solo-btn"
        lockTestId="lock-btn"
        visibilityTestId="vis-btn"
        visibilityTitle="Hide"
        isVisible
        isLocked={false}
        lockTitle="Lock"
        onToggleSolo={onToggleSolo}
        onToggleLock={onToggleLock}
        onToggleVisibility={onToggleVisibility}
      />
    );

    fireEvent.click(screen.getByTestId('solo-btn'));
    expect(onToggleSolo).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('lock-btn'));
    expect(onToggleLock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('vis-btn'));
    expect(onToggleVisibility).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('vis-btn'), { altKey: true });
    expect(onToggleSolo).toHaveBeenCalledTimes(2);
  });

  it('disables lock button when lock is inherited from parent group', () => {
    render(
      <LayerViewActionButtons
        lockTestId="lock-btn"
        visibilityTestId="vis-btn"
        visibilityTitle="Show"
        isVisible={false}
        isLocked
        isInheritedLock
        lockTitle="Locked by group"
        onToggleVisibility={vi.fn()}
      />
    );

    expect(screen.getByTestId('lock-btn')).toBeDisabled();
  });
});
