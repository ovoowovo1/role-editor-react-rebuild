// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerListHeader } from './LayerListHeader';

afterEach(cleanup);

describe('LayerListHeader', () => {
  it('renders counts, toolbar actions, and solo/lock banners', () => {
    const onGroupSelected = vi.fn();
    const onOpenSelectItems = vi.fn();
    const onClearAllSolo = vi.fn();
    const onUnlockAllLayers = vi.fn();

    render(
      <LayerListHeader
        layerCount={5}
        groupCount={2}
        canGroupSelected
        isSoloActive
        soloCount={1}
        hasAnyLocked
        lockedCount={2}
        onGroupSelected={onGroupSelected}
        onOpenSelectItems={onOpenSelectItems}
        onClearAllSolo={onClearAllSolo}
        onUnlockAllLayers={onUnlockAllLayers}
      />
    );

    expect(screen.getByText('5')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('group-selected-button'));
    expect(onGroupSelected).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('clear-all-solo-button'));
    expect(onClearAllSolo).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('unlock-all-layers-button'));
    expect(onUnlockAllLayers).toHaveBeenCalledTimes(1);
  });
});
