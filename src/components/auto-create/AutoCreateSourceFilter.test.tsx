// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoCreateSourceFilter } from './AutoCreateSourceFilter';

afterEach(cleanup);

describe('AutoCreateSourceFilter', () => {
  it('filters source titles, toggles checkboxes, and invokes bulk actions', () => {
    const onSearchChange = vi.fn();
    const onUseAll = vi.fn();
    const onUseVisible = vi.fn();
    const onExcludeVisible = vi.fn();
    const onToggleTitle = vi.fn();

    const items = [
      { title: 'Skydow Deco', count: 12 },
      { title: 'Royal Deco', count: 8 }
    ];

    render(
      <AutoCreateSourceFilter
        sourceTitleItems={items}
        visibleSourceTitleItems={items}
        excludedTitleSet={new Set(['Royal Deco'])}
        filteredOptionCount={12}
        totalOptionCount={20}
        usedTitleCount={1}
        search=""
        running={false}
        onSearchChange={onSearchChange}
        onUseAll={onUseAll}
        onUseVisible={onUseVisible}
        onExcludeVisible={onExcludeVisible}
        onToggleTitle={onToggleTitle}
      />
    );

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Sky' } });
    expect(onSearchChange).toHaveBeenCalledWith('Sky');

    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes[0]).toBeChecked();
    expect(checkboxes[1]).not.toBeChecked();
    fireEvent.click(checkboxes[1]);
    expect(onToggleTitle).toHaveBeenCalledWith('Royal Deco', true);

    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    fireEvent.click(buttons[2]);
    expect(onUseAll).toHaveBeenCalledTimes(1);
    expect(onUseVisible).toHaveBeenCalledTimes(1);
    expect(onExcludeVisible).toHaveBeenCalledTimes(1);
  });
});
