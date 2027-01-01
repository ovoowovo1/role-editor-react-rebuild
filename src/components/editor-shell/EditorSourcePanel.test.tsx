// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import type { PartOption } from '../../types/role';
import { EditorSourcePanel, EditorToolsPanel } from './EditorSourcePanel';
import type { EditorApi, ShellState } from './types';

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(cleanup);

const sampleOption: PartOption = {
  id: 'opt-1',
  code: 'deco_1',
  category: 'deco',
  label: 'Star Wing',
  icon: 'data:image/png;base64,iVBORw0KGgo=',
  accent: '#ffffff',
  secondary: '#000000',
  mockKind: 'deco',
  source: 'gaf'
};

describe('EditorSourcePanel', () => {
  it('picks an option and reports status message', () => {
    const choosePart = vi.fn();
    const setStatus = vi.fn();

    render(<EditorSourcePanel selectedTab="deco" options={[sampleOption]} choosePart={choosePart} setStatus={setStatus} />);

    fireEvent.click(screen.getByTitle('Star Wing (deco_1)'));
    expect(choosePart).toHaveBeenCalledWith('deco', sampleOption);
    expect(setStatus).toHaveBeenCalledTimes(1);
  });

  it('renders nothing from EditorToolsPanel when topBarMode is part', () => {
    const role = createDefaultRole();
    const { container } = render(
      <EditorToolsPanel
        editor={{ role, roleRef: { current: role }, visibleOptionsByTab: { deco: [], head: [], hand: [], foot: [], cape: [] } } as unknown as EditorApi}
        shell={{ topBarMode: 'part' } as unknown as ShellState}
        setStatus={vi.fn()}
        onAddReferenceImage={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
