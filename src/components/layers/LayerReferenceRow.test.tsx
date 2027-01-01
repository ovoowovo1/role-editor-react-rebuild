// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReferenceImageRow } from './LayerReferenceRow';
import type { LayerReferenceImageRowModel } from './layerListModels';

afterEach(cleanup);

const sampleRow: LayerReferenceImageRowModel = {
  key: 'reference-image:ref-1',
  type: 'reference-image',
  rowId: 'reference-image:ref-1',
  depth: 0,
  referenceImage: {
    id: 'ref-1',
    name: 'outline.png',
    src: 'data:image/png;base64,iVBORw0KGgo=',
    visible: true
  },
  selected: true
};

describe('ReferenceImageRow', () => {
  it('selects, toggles visibility/lock, and deletes reference image row', () => {
    const onSelect = vi.fn();
    const onToggleVisibility = vi.fn();
    const onToggleLock = vi.fn();
    const onDelete = vi.fn();

    render(<ReferenceImageRow row={sampleRow} onSelect={onSelect} onToggleVisibility={onToggleVisibility} onToggleLock={onToggleLock} onDelete={onDelete} />);

    fireEvent.click(screen.getByTestId('reference-image-row-ref-1'));
    expect(onSelect).toHaveBeenCalledWith('ref-1');

    fireEvent.click(screen.getByTestId('reference-image-visibility-ref-1'));
    expect(onToggleVisibility).toHaveBeenCalledWith('ref-1');

    fireEvent.click(screen.getByTestId('reference-image-lock-ref-1'));
    expect(onToggleLock).toHaveBeenCalledWith('ref-1');

    fireEvent.click(screen.getByTestId('reference-image-delete-ref-1'));
    expect(onDelete).toHaveBeenCalledWith('ref-1');
  });
});
