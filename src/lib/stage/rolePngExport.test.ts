import { describe, expect, it } from 'vitest';
import {
  buildPngExportFilename,
  computePngOutputDimensions,
  computeShowcaseLayout,
  computeTrimmedBounds
} from './rolePngExport';

describe('rolePngExport helpers', () => {
  it('computes 1x / 2x / 4x single PNG output dimensions', () => {
    expect(computePngOutputDimensions('single', 1, 'transparent')).toEqual({ width: 256, height: 256 });
    expect(computePngOutputDimensions('single', 2, 'transparent')).toEqual({ width: 512, height: 512 });
    expect(computePngOutputDimensions('single', 4, 'dark')).toEqual({ width: 1024, height: 1024 });
  });

  it('computes showcase card layout cleanly for transparent and dark backgrounds', () => {
    expect(computeShowcaseLayout(1, 'transparent')).toMatchObject({
      width: 1024,
      height: 256,
      gap: 0,
      padX: 0
    });
    const dark2x = computeShowcaseLayout(2, 'dark');
    expect(dark2x.cellSize).toBe(512);
    expect(dark2x.width).toBe(24 * 2 * 2 + 512 * 4 + 16 * 2 * 3);
    expect(dark2x.height).toBe(24 * 2 + 512 + 56 * 2);
  });

  it('clamps trimmed transparent bounds safely inside canvas', () => {
    expect(computeTrimmedBounds(null, 256, 256, 4)).toEqual({ x: 0, y: 0, width: 256, height: 256 });
    expect(computeTrimmedBounds({ minX: 2, minY: 1, maxX: 254, maxY: 255 }, 256, 256, 4)).toEqual({
      x: 0,
      y: 0,
      width: 256,
      height: 256
    });
    expect(computeTrimmedBounds({ minX: 50, minY: 60, maxX: 99, maxY: 119 }, 256, 256, 4)).toEqual({
      x: 46,
      y: 56,
      width: 58,
      height: 68
    });
  });

  it('builds descriptive filenames per mode and scale', () => {
    expect(buildPngExportFilename('single', 2)).toBe('role-2x.png');
    expect(buildPngExportFilename('showcase', 4)).toBe('role-showcase-4x.png');
  });
});
