// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import type { InsertDraftSettings } from '../../hooks/useRoleEditor';
import type { PartOption } from '../../types/role';
import { ExtraPanel } from './ExtraPanel';

afterEach(cleanup);

const defaultInsertSettings: InsertDraftSettings = {
  placement: 'top',
  index: '1',
  scopes: { palette: true, copy: true, mergeBatch: true }
};

const sampleDecos: PartOption[] = [
  {
    id: 'deco-1',
    code: 'deco_1',
    category: 'deco',
    label: 'Deco 1',
    icon: 'data:image/png;base64,iVBORw0KGgo=',
    accent: '#ffffff',
    secondary: '#000000',
    mockKind: 'deco',
    source: 'gaf'
  }
];

describe('ExtraPanel', () => {
  it('renders chooser entries and activates pinOutline / blackAreaFill modes on entry selection', () => {
    const role = createDefaultRole();
    const onPinOutlineModeChange = vi.fn();
    const onBlackAreaFillModeChange = vi.fn();

    render(
      <ExtraPanel
        decoOptions={sampleDecos}
        role={role}
        insertDraftSettings={defaultInsertSettings}
        brushFillActive={false}
        brushFillBrushSize={20}
        brushFillMask={{ points: [] }}
        onBrushFillActiveChange={vi.fn()}
        onBrushFillBrushSizeChange={vi.fn()}
        onBrushFillClear={vi.fn()}
        onPinOutlineModeChange={onPinOutlineModeChange}
        onBlackAreaFillModeChange={onBlackAreaFillModeChange}
        onInsert={vi.fn()}
        onStatus={vi.fn()}
        onAddReferenceImage={vi.fn()}
      />
    );

    const pinEntry = screen.getByTestId('extra-entry-pin-outline-button');
    fireEvent.click(pinEntry);
    expect(onPinOutlineModeChange).toHaveBeenCalledWith('add');

    const backButton = screen.getByTestId('extra-entry-back');
    fireEvent.click(backButton);
    expect(onPinOutlineModeChange).toHaveBeenCalledWith('off');

    const blackFillEntry = screen.getByTestId('extra-entry-black-area-fill-button');
    fireEvent.click(blackFillEntry);
    expect(onBlackAreaFillModeChange).toHaveBeenCalledWith('add');
  });
});
