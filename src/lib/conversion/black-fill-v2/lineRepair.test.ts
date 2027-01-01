import { expect, it } from 'vitest';
import { detectLines, LineHistory } from './lineRepair';
import type { Verified } from './qualityValidator';

function fixture(step = 1, count = 11, start = 42) {
  const mask = new Uint8Array(400);
  for (let i = 0; i < count; i++) mask[start + i * step] = 8;
  return {
    grid: { width: 20, height: 20, zone: new Uint8Array(400).fill(1), step: 0.1, x: 0, y: 0, total: 400 },
    mask,
    result: {}
  } as Verified;
}
it('measures straight and diagonal lines in world units and skips speckles, blocks and pockets', () => {
  const lengths = ([step, n]: number[]) => {
    const v = fixture(step, n);
    return detectLines(v.mask, v.grid).map(l => l.length);
  };
  expect(lengths([1, 11])).toEqual([1]);
  expect(lengths([21, 11])[0]).toBeCloseTo(Math.SQRT2);
  expect(lengths([1, 3])).toEqual([]);
  const v = fixture();
  v.grid.zone.fill(2);
  expect(detectLines(v.mask, v.grid)).toEqual([]);
  v.grid.zone.fill(1);
  for (let i = 2; i < 13; i++) v.mask.fill(8, i * 20 + 2, i * 20 + 13);
  expect(detectLines(v.mask, v.grid)).toEqual([]);
});
it('protects repaired positions across multiple publications without blocking unrelated lines', () => {
  const h = new LineHistory();
  h.publish(fixture());
  h.publish(fixture(1, 0));
  const other = fixture(1, 11, 102);
  expect(h.allows(other)).toBe(true);
  h.publish(other);
  expect(h.allows(fixture())).toBe(false);
});
