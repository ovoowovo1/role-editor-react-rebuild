import { buildEdgeBboxes } from '../pinOutlineGeometry';
import { it, expect } from 'vitest';
import { swapGaps } from './whiteSwapGaps';
import { whiteSwapTrials } from './whiteSwap';
import type { Grid, Pose, Shape } from './types';
import { cpuScore as third } from './thirdOptimize';
import { cpuScore as royal } from './royalOptimize';

const grid: Grid = { width: 9, height: 7, x: 0, y: 0, step: 0.1, total: 63, zone: new Uint8Array(63).fill(1) };
it('separates holes touching the outline from interior holes and ignores covered cells', async () => {
  const cells = new Uint8Array(63).fill(2);
  cells[0] = 0;
  cells[33] = 0;
  const holes = await swapGaps(grid, cells);
  expect(holes.map(h => h.edge)).toEqual([true, false]);
  expect(await swapGaps(grid, new Uint8Array(63).fill(2))).toEqual([]);
});
it('keeps 500 layers, preserves the source and honours cancellation', async () => {
  const stack = Array.from(
    { length: 500 },
    (_, i) =>
      ({
        x: i / 500,
        y: 0.5,
        cos: 1,
        sin: 0,
        sx: 0.05,
        sy: 0.05,
        deg: 0,
        m: {
          part: { code: 'third_deco_45' },
          hull: [
            { x: -1, y: -1 },
            { x: 1, y: -1 },
            { x: 1, y: 1 },
            { x: -1, y: 1 }
          ]
        }
      }) as unknown as Pose
  );
  const polygon = [
    { x: -2, y: -2 },
    { x: 2, y: -2 },
    { x: 2, y: 2 },
    { x: -2, y: 2 }
  ];
  const shape = { polygon, edges: buildEdgeBboxes(polygon), grid, range: 60 } as unknown as Shape;
  const score = async () => new Float32Array(3000);
  expect(await whiteSwapTrials(stack, shape, grid, new Uint8Array(63), score, 0, async () => false)).toEqual([]);
  const original = JSON.stringify(stack);
  let calls = 0;
  const trials = await whiteSwapTrials(
    stack,
    shape,
    grid,
    new Uint8Array(63),
    async () => {
      const values = new Float32Array(3000);
      if (++calls === 2) values[3] = 1;
      return values;
    },
    0,
    async () => true
  );
  expect(trials.length).toBeGreaterThan(0);
  expect(trials.every(t => t.length === 500 && t.filter(p => !stack.includes(p)).length === 1)).toBe(true);
  expect(JSON.stringify(stack)).toBe(original);
});
for (const [name, score, w, h] of [
  ['third', third, 15, 23],
  ['royal', royal, 21, 17]
] as const) {
  it(name + ' ranks white above tinted and transparent trials on CPU', async () => {
    const p = new Float32Array([0, 0, 1, 1, 1, 0]);
    const rgba = new Uint8Array(w * h * 4).fill(255);
    const run = () => score(grid, { rgba } as Pose['m'], 1)(p, 1, 1, 13, -2);
    expect((await run())[3]).toBe(0);
    for (let i = 0; i < rgba.length; i += 4) rgba[i + (name === 'third' ? 0 : 2)] = 0;
    expect((await run())[2]).toBe(63);
    rgba.fill(0);
    expect((await run())[3]).toBe(63);
  });
}
