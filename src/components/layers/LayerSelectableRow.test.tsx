// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { HeadRow, LayerItemRow } from './LayerSelectableRow';
import type { LayerHeadRowModel, LayerItemRowModel } from './layerListModels';

afterEach(cleanup);

const itemRow: LayerItemRowModel = {
  key: 'layer:d1',
  type: 'item',
  rowId: 'layer:d1',
  deco: {
    id: 'd1',
    assetId: 'deco_1',
    visible: true
  },
  index: 0,
  depth: 0,
  grouped: false,
  selected: true
};

const headRow: LayerHeadRowModel = {
  key: HEAD_LAYER_ID,
  type: 'head',
  rowId: HEAD_LAYER_ID,
  index: 1,
  depth: 0,
  grouped: false,
  selected: false
};

describe('LayerSelectableRow', () => {
  it('renders LayerItemRow and handles select, visibility, and delete', () => {
    const onSelect = vi.fn();
    const onToggleVisibility = vi.fn();
    const onDelete = vi.fn();

    render(<LayerItemRow row={itemRow} onSelect={onSelect} onToggleVisibility={onToggleVisibility} onDelete={onDelete} />);

    fireEvent.click(screen.getByTestId('layer-row-d1'));
    expect(onSelect).toHaveBeenCalledWith('d1', false);

    fireEvent.click(screen.getByTestId('layer-visibility-d1'));
    expect(onToggleVisibility).toHaveBeenCalledWith('d1');

    fireEvent.click(screen.getByTestId('layer-delete-d1'));
    expect(onDelete).toHaveBeenCalledWith('d1');
  });

  it('renders HeadRow with disabled delete button and triggers select/visibility', () => {
    const onSelect = vi.fn();
    const onToggleVisibility = vi.fn();

    render(<HeadRow row={headRow} headVisible headOptionId="head_1" onSelect={onSelect} onToggleVisibility={onToggleVisibility} />);

    fireEvent.click(screen.getByTestId('layer-row-head'));
    expect(onSelect).toHaveBeenCalledWith(HEAD_LAYER_ID, false);
    expect(screen.getByTestId('layer-delete-head')).toBeDisabled();
  });
});
