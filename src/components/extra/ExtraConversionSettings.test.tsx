// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PartOption } from '../../types/role';
import { ExtraConversionSettings } from './ExtraConversionSettings';
import { DEFAULT_IMAGE_OPTIONS } from './extraPanelModels';

afterEach(cleanup);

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

describe('ExtraConversionSettings', () => {
  it('switches quality presets and updates brush controls when in brush mode', () => {
    const onPreset = vi.fn();
    const onPatchOptions = vi.fn();
    const onBrushFillBrushSizeChange = vi.fn();

    render(
      <ExtraConversionSettings
        toolMode="brush"
        quality="balanced"
        options={DEFAULT_IMAGE_OPTIONS}
        brushFillBrushSize={20}
        brushSourceMode="color"
        brushColor="#ff00aa"
        brushDecoId="deco-1"
        decoOptions={sampleDecos}
        onPreset={onPreset}
        onPatchOptions={onPatchOptions}
        onBrushFillBrushSizeChange={onBrushFillBrushSizeChange}
        onBrushSourceModeChange={vi.fn()}
        onBrushColorChange={vi.fn()}
        onBrushDecoIdChange={vi.fn()}
      />
    );

    const presetButtons = screen.getAllByRole('button');
    fireEvent.click(presetButtons[0]);
    expect(onPreset).toHaveBeenCalledTimes(1);

    const sliders = screen.getAllByRole('slider');
    fireEvent.change(sliders[0], { target: { value: '32' } });
    expect(onBrushFillBrushSizeChange).toHaveBeenCalledWith(32);
  });
});
