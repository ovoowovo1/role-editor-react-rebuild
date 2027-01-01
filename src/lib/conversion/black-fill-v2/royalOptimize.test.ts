import { expect, it, vi } from 'vitest';
import { cpuScore, refineRoyal, royalScore, texture } from './royalOptimize';
import { ThirdBackend } from './thirdGpu';
import type { Material, Shape } from './types';

const rgba = new Uint8Array(21 * 17 * 4);
rgba.set([247, 147, 30, 255], 4 * (8 * 21 + 10));
rgba.set([246, 246, 246, 255], 4 * (14 * 21 + 10));
const m = { rgba, part: { code: 'royal_deco_47' } } as Material;
const grid = { x: -0.2, y: -0.2, width: 8, height: 22, step: 0.05, zone: new Uint8Array(176).fill(1), total: 176 };

it('distinguishes the Royal orange body from its white lip and transparent padding', () => {
  const t = texture(m);
  expect(t[2 * (9 * 23 + 11) + 1]).toBeCloseTo(216 / 255);
  expect(t[2 * (15 * 23 + 11) + 1]).toBe(0);
  expect(t[0]).toBe(0);
});

it('replays the Royal score on CPU after retrying the device and keeps deletion costs', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const status = vi.fn();
    const backend = new ThirdBackend(status, async () => {
      throw Error('unavailable');
    });
    const p = new Float32Array([0, 0, 0.1, 0.1, 1, 0]);
    const expected = await cpuScore(grid, m, 1)(p, 1, 1, 0, 80);
    expect(expected[5]).toBeGreaterThan(0);
    expect(await royalScore(grid, m, backend)(p, 1, 1, 0, 80)).toEqual(expected);
    expect(status.mock.calls.flat()).toEqual(['retrying', 'cpu']);
  } finally {
    warn.mockRestore();
  }
});

it('refuses non-Royal materials before dispatch', async () => {
  const score = vi.fn();
  await expect(
    refineRoyal({ polygon: [] } as unknown as Shape, grid, { ...m, part: { ...m.part, code: 'third_deco_45' } }, [], 0, async () => true, score, true)
  ).resolves.toBeNull();
  expect(score).not.toHaveBeenCalled();
});
