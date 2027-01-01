// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ColorBlockPreset } from '../data/colorBlocks';
import { ColorBlockGrid } from './ColorBlockGrid';

afterEach(cleanup);

const samplePresets: ColorBlockPreset[] = [
  {
    id: 'preset-red',
    camp: 'skydow',
    name: 'Crimson Block',
    label: 'Crimson Block',
    color: '#cc2233',
    deco: [{ c: 'deco_1', x: 0, y: 0, sx: 1, sy: 1, r: 0 }]
  },
  {
    id: 'preset-blue',
    camp: 'skydow',
    name: 'Azure Block',
    label: 'Azure Block',
    color: '#2266cc',
    deco: [{ c: 'deco_2', x: 0, y: 0, sx: 1, sy: 1, r: 0 }]
  }
];

describe('ColorBlockGrid', () => {
  it('renders presets, shows error when provided, and calls onPick on click', () => {
    const onPick = vi.fn();
    render(<ColorBlockGrid presets={samplePresets} error="Offline cache" onPick={onPick} />);

    expect(screen.getByText('Offline cache')).toBeInTheDocument();
    expect(screen.getByText('Crimson Block')).toBeInTheDocument();
    expect(screen.getByText('Azure Block')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Crimson Block').closest('button') as HTMLButtonElement);
    expect(onPick).toHaveBeenCalledWith(samplePresets[0]);
  });
});
