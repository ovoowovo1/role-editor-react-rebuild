// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import { EMPTY_PIN_OUTLINE_DRAFT } from '../../types/pinOutline';
import { PinOutlinePanel } from './PinOutlinePanel';

afterEach(cleanup);

describe('PinOutlinePanel', () => {
  it('renders stage mode buttons and forwards mode change callbacks', () => {
    const onModeChange = vi.fn();
    render(
      <PinOutlinePanel
        decoOptions={[]}
        role={createDefaultRole()}
        mode="add"
        draft={EMPTY_PIN_OUTLINE_DRAFT}
        lastGroupId={null}
        onModeChange={onModeChange}
        onDraftChange={vi.fn()}
        onDeleteSelectedPin={vi.fn()}
        onClearDraft={vi.fn()}
        onLastGroupIdChange={vi.fn()}
        onReplaceGroupBatch={vi.fn(() => ({ count: 0, groupId: null }))}
        onStatus={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId('pin-outline-mode-edit'));
    expect(onModeChange).toHaveBeenCalledWith('edit');
  });
});
