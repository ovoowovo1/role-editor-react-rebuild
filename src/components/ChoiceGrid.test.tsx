// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PartOption } from '../types/role';
import { ChoiceGrid } from './ChoiceGrid';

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

const sampleOptions: PartOption[] = [
  {
    id: 'opt-1',
    code: 'deco_1',
    category: 'deco',
    label: 'Star Wing',
    icon: 'data:image/png;base64,iVBORw0KGgo=',
    accent: '#ffffff',
    secondary: '#000000',
    mockKind: 'deco',
    source: 'gaf'
  },
  {
    id: 'opt-2',
    code: 'deco_2',
    category: 'deco',
    label: 'Moon Blade',
    icon: 'data:image/png;base64,iVBORw0KGgo=',
    accent: '#ffffff',
    secondary: '#000000',
    mockKind: 'deco',
    source: 'gaf'
  }
];

describe('ChoiceGrid', () => {
  it('renders options, highlights selected option, and invokes onPick when clicked', () => {
    const onPick = vi.fn();
    render(<ChoiceGrid tab="deco" options={sampleOptions} selectedOptionId="opt-2" onPick={onPick} />);

    const starBtn = screen.getByTitle('Star Wing (deco_1)');
    const moonBtn = screen.getByTitle('Moon Blade (deco_2)');

    expect(starBtn).not.toHaveClass('selected');
    expect(moonBtn).toHaveClass('selected');

    fireEvent.click(starBtn);
    expect(onPick).toHaveBeenCalledWith(sampleOptions[0]);
  });
});
