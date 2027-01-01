import { expect, it } from 'vitest';
import { equalBytes } from './byteEquality';

it('preserves null, identity, empty and unequal length behavior', () => {
  expect(equalBytes(null, null)).toBe(true);
  expect(equalBytes(null, new Uint8Array())).toBe(false);
  expect(equalBytes(new Uint8Array(), null)).toBe(false);
  expect(equalBytes(new Uint8Array(), new Uint8Array())).toBe(true);
  const bytes = Uint8Array.of(1, 2, 3);
  expect(equalBytes(bytes, bytes)).toBe(true);
  expect(equalBytes(bytes, bytes.subarray(1))).toBe(false);
});

it.each([0, 1, 2, 3].flatMap(leftOffset => [0, 1, 2, 3].map(rightOffset => ({ leftOffset, rightOffset }))))(
  'checks every byte of aligned or unaligned views ($leftOffset, $rightOffset)',
  ({ leftOffset, rightOffset }) => {
    for (const length of [1, 3, 4, 31, 63, 64, 65, 66, 67, 4099]) {
      const a = new Uint8Array(new ArrayBuffer(length + leftOffset + 5), leftOffset, length);
      const b = new Uint8Array(new ArrayBuffer(length + rightOffset + 3), rightOffset, length);
      for (let i = 0; i < length; i++) a[i] = b[i] = i % 251;
      expect(equalBytes(a, b)).toBe(true);
      for (const index of new Set([0, Math.floor(length / 2), length - 1])) {
        b[index] ^= 1;
        expect(equalBytes(a, b)).toBe(false);
        expect(equalBytes(b, a)).toBe(false);
        b[index] ^= 1;
      }
    }
  }
);
