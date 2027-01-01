// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import type { InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import { EMPTY_BLACK_AREA_FILL_DRAFT } from '../../types/blackAreaFill';
import { BlackAreaFillPanel } from './BlackAreaFillPanel';

afterEach(cleanup);

const insertSettings: InsertDraftSettings = {
  placement: 'top',
  index: '1',
  scopes: { palette: true, copy: true, mergeBatch: true }
};

describe('BlackAreaFillPanel', () => {
  it('renders zone editor and settings form and forwards mode changes', () => {
    const onModeChange = vi.fn();
    render(
      <BlackAreaFillPanel
        decoOptions={[]}
        role={createDefaultRole()}
        insertDraftSettings={insertSettings}
        mode="add"
        draft={EMPTY_BLACK_AREA_FILL_DRAFT}
        lastGroupId={null}
        onModeChange={onModeChange}
        onDraftChange={vi.fn()}
        onActiveZoneChange={vi.fn()}
        onDeleteSelectedPin={vi.fn()}
        onClearZone={vi.fn()}
        onClearAll={vi.fn()}
        onLastGroupIdChange={vi.fn()}
        onReplaceGroupBatch={vi.fn(() => ({ count: 0, groupId: null }))}
        onStatus={vi.fn()}
      />
    );

    expect(screen.getByTestId('black-fill-target-coverage')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('black-fill-mode-edit'));
    expect(onModeChange).toHaveBeenCalledWith('edit');
  });
});
