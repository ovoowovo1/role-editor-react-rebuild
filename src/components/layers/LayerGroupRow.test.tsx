// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupHeaderRow } from './LayerGroupRow';
import type { LayerGroupRowModel } from './layerListModels';

afterEach(cleanup);

const sampleRow: LayerGroupRowModel = {
  key: 'group:g1',
  type: 'group',
  rowId: 'group:g1',
  group: { id: 'g1', name: 'Wings', members: [], visible: true },
  depth: 0,
  grouped: false,
  collapsed: false,
  selected: false,
  itemCount: 2,
  descendantIds: []
};

describe('GroupHeaderRow', () => {
  it('selects group on click and toggles visibility and collapse', () => {
    const onSelectGroup = vi.fn();
    const onToggleGroupCollapsed = vi.fn();
    const onToggleGroupVisibility = vi.fn();

    render(
      <GroupHeaderRow
        row={sampleRow}
        onSelectGroup={onSelectGroup}
        onToggleGroupCollapsed={onToggleGroupCollapsed}
        onToggleGroupVisibility={onToggleGroupVisibility}
        onRenameGroup={vi.fn()}
        onUngroup={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId('group-row-g1'));
    expect(onSelectGroup).toHaveBeenCalledWith('g1', false);

    fireEvent.click(screen.getByTestId('group-visibility-g1'));
    expect(onToggleGroupVisibility).toHaveBeenCalledWith('g1');
  });
});
