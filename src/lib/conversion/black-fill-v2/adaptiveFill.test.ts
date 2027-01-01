import { expect, it } from 'vitest';
import { gapMap } from './adaptiveFill';
import type { Grid } from './types';

function gridFor(width: number, height: number): Grid {
  return { width, height, x: 0, y: 0, step: 1, total: width * height, zone: new Uint8Array(width * height) };
}

it.each([2, 4] as const)('returns the last occupied sample in a ragged %sx bin', stride => {
  const grid = gridFor(stride + 1, stride + 1);
  const cells = new Uint8Array(grid.width * grid.height);
  cells[0] = 1;
  cells[(stride - 1) * grid.width + stride - 1] = 4;
  const before = cells.slice();
  const pick = gapMap(grid, cells, stride);
  for (const seed of [0, 1, 5, 19, 100000]) {
    expect(pick(seed)).toEqual({ at: { x: stride - 0.5, y: stride - 0.5 }, angle: 0, size: stride * 2 });
  }
  expect(cells).toEqual(before);
});

it.each([2, 4] as const)('preserves a one-cell crack at the last bin and ignores non-gap codes (%sx)', stride => {
  const grid = gridFor(stride * 2 + 1, stride * 2 + 1);
  const cells = new Uint8Array(grid.width * grid.height).fill(2);
  cells[0] = 3;
  cells[1] = 5;
  expect(gapMap(grid, cells, stride)(0)).toBeNull();
  cells[cells.length - 1] = 4;
  expect(gapMap(grid, cells, stride)(25)).toEqual({
    at: { x: grid.width - 0.5, y: grid.height - 0.5 },
    angle: 0,
    size: stride * 2
  });
});

it('keeps stable component ordering and selects the same largest-distance tie', () => {
  const grid = gridFor(16, 8);
  const cells = new Uint8Array(grid.width * grid.height);
  // Two equal-length disconnected regions. BFS order is left then right.
  cells[0] = cells[2] = cells[12] = cells[14] = 1;
  const pick = gapMap(grid, cells, 2);
  expect(pick(0)?.at).toEqual({ x: 0.5, y: 0.5 });
  expect(pick(1)?.at).toEqual({ x: 2.5, y: 0.5 });
  expect(pick(3)?.at).toEqual({ x: 14.5, y: 0.5 });
  // Starting on a maximum in a tie must not jump to the first maximum.
  expect(pick(35)?.at).toEqual({ x: 14.5, y: 0.5 });
});

it.each([2, 4] as const)('chooses the first maximum distance when the seeded start is not already maximal (%sx)', stride => {
  const grid = gridFor(stride * 5, stride * 5);
  const cells = new Uint8Array(grid.width * grid.height).fill(1);
  const pick = gapMap(grid, cells, stride);
  // Center of five-by-five bins is 3 cells from the virtual exterior.
  expect(pick(0)?.size).toBe(3 * stride * 2);
  expect(pick(0)?.at).toEqual({ x: 3 * stride - 0.5, y: 3 * stride - 0.5 });
  expect(pick(5)).toEqual(pick(0));
});
