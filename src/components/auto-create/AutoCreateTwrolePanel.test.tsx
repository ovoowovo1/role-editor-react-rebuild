// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import type { InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import type { PartOption } from '../../types/role';
import { AutoCreateTwrolePanelContent } from './AutoCreateTwrolePanel';

afterEach(cleanup);

const insertDraftSettings: InsertDraftSettings = {
  placement: 'top',
  index: '1',
  scopes: { palette: true, copy: true, mergeBatch: true }
};

const decoOptions: PartOption[] = [
  {
    id: 'deco-1',
    code: 'deco_1',
    category: 'deco',
    label: 'Skydow Deco 1',
    icon: 'data:image/png;base64,iVBORw0KGgo=',
    accent: '#ffffff',
    secondary: '#000000',
    mockKind: 'deco',
    source: 'gaf'
  }
];

describe('AutoCreateTwrolePanelContent', () => {
  it('renders settings, source filter, and disabled generate button before file upload', () => {
    render(
      <AutoCreateTwrolePanelContent
        decoOptions={decoOptions}
        role={createDefaultRole()}
        insertDraftSettings={insertDraftSettings}
        onInsert={vi.fn(() => 0)}
        onStatus={vi.fn()}
      />
    );

    expect(screen.getByTestId('auto-create-generate-button')).toBeDisabled();
    expect(screen.getAllByRole('spinbutton').length).toBe(3);
  });
});
