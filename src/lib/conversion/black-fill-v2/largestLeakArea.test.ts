import { expect, it } from 'vitest';
import { largestLeakArea } from './largestLeakArea';

it.each([
  { width: 4, leakIndices: [3, 4], expected: 1 },
  { width: 4, leakIndices: [3, 8], expected: 1 },
  { width: 4, leakIndices: [1, 6, 9], expected: 3 },
  { width: 1, leakIndices: [0, 2], expected: 1 },
])('checks row boundaries and diagonals for $leakIndices', ({ width, leakIndices, expected }) => {
  const mask = new Uint8Array(width * 3);
  for (const i of leakIndices) mask[i] = 1;
  expect(largestLeakArea(mask.slice(), width, 0.5)).toBe(expected / 4);
  expect(largestLeakArea(mask, width, 0.5, [{ leakIndices }])).toBe(expected / 4);
});
