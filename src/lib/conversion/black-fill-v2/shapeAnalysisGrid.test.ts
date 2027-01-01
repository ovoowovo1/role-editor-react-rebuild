import { expect, it } from 'vitest';
import { makeGrid } from './shapeAnalysis';

const rectangle = (left: number, top: number, right: number, bottom: number) => [
  { x: left, y: top },
  { x: right, y: top },
  { x: right, y: bottom },
  { x: left, y: bottom }
];

it('counts target cells after overlapping dumps have replaced them', () => {
  const target = rectangle(-2, -1, 8, 6);
  const dumps = [rectangle(0, 0, 4, 4), rectangle(2, 2, 6, 5)];
  const grid = makeGrid(target, dumps, 1);
  const count = [0, 0, 0];
  for (let y = 0; y < grid.height; y++) {
    for (let x = 0; x < grid.width; x++) {
      const wx = grid.x + (x + 0.5) * grid.step;
      const wy = grid.y + (y + 0.5) * grid.step;
      const inTarget = wx > -2 && wx < 8 && wy > -1 && wy < 6;
      const inDump = (wx > 0 && wx < 4 && wy > 0 && wy < 4) || (wx > 2 && wx < 6 && wy > 2 && wy < 5);
      const expected = inDump ? 2 : inTarget ? 1 : 0;
      expect(grid.zone[y * grid.width + x]).toBe(expected);
      count[expected]++;
    }
  }
  expect(count.slice(1)).toEqual([46, 24]);
  expect(grid.total).toBe(46);
});

it('keeps empty span rows clear in a concave target, with either polygon winding', () => {
  const target = [
    { x: -4.2, y: -4.2 },
    { x: 4.2, y: -4.2 },
    { x: 4.2, y: 4.2 },
    { x: 1.2, y: 4.2 },
    { x: 1.2, y: -1.2 },
    { x: -1.2, y: -1.2 },
    { x: -1.2, y: 4.2 },
    { x: -4.2, y: 4.2 }
  ];
  const forward = makeGrid(target, [], 0.5);
  const backward = makeGrid(target.slice().reverse(), [], 0.5);
  expect(forward).toEqual(backward);
  const at = (wx: number, wy: number) =>
    forward.zone[Math.floor((wy - forward.y) / forward.step) * forward.width + Math.floor((wx - forward.x) / forward.step)];
  expect(at(-2, 1)).toBe(1);
  expect(at(2, 1)).toBe(1);
  expect(at(0, 1)).toBe(0);
  expect(at(0, -2)).toBe(1);
  expect(forward.total).toBe(forward.zone.filter(value => value === 1).length);
});
