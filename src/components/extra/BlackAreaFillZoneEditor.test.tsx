// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_BLACK_AREA_FILL_DRAFT } from '../../types/blackAreaFill';
import { EMPTY_PIN_OUTLINE_DRAFT } from '../../types/pinOutline';
import { BlackAreaFillZoneEditor } from './BlackAreaFillZoneEditor';

afterEach(cleanup);

describe('BlackAreaFillZoneEditor', () => {
  it('switches black/white mode for third camp and adds dump zones', () => {
    const onUseWhiteChange = vi.fn();
    const onAddDumpZone = vi.fn();

    render(
      <BlackAreaFillZoneEditor
        camp="third"
        useWhite={false}
        whiteCamp={undefined}
        running={false}
        mode="add"
        draft={EMPTY_BLACK_AREA_FILL_DRAFT}
        dumpDrafts={[EMPTY_PIN_OUTLINE_DRAFT]}
        activeDumpIndex={0}
        activeDraft={EMPTY_PIN_OUTLINE_DRAFT}
        containment={{
          targetClosed: false,
          hasClosedDump: false,
          hasUnclosedNonEmptyDump: false,
          hasOutOfBoundsDump: false,
          isContained: false,
          dumpResults: [],
          closedDumpPolygons: [],
          targetPolygon: [],
          targetEdgeErrors: {}
        }}
        onUseWhiteChange={onUseWhiteChange}
        onModeChange={vi.fn()}
        onDraftChange={vi.fn()}
        onActiveZoneChange={vi.fn()}
        onDeleteSelectedPin={vi.fn()}
        onClearZone={vi.fn()}
        onAddDumpZone={onAddDumpZone}
        onClearAll={vi.fn()}
      />
    );

    const modeButtons = screen.getAllByRole('button', { pressed: false });
    fireEvent.click(modeButtons[0]); // white mode toggle
    expect(onUseWhiteChange).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByTestId('black-fill-dump-add'));
    expect(onAddDumpZone).toHaveBeenCalledTimes(1);
  });
});
