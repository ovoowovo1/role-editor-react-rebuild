import { afterEach, expect, it, vi } from 'vitest';
import { ThirdBackend, type ThirdCompute } from './thirdGpu';
import { cpuScore, planes } from './thirdOptimize';
import type { Material, Shape } from './types';

afterEach(() => vi.restoreAllMocks());

function device() {
  return { close: vi.fn() } as unknown as ThirdCompute;
}

it('replays a lost batch once and keeps the replacement device', async () => {
  const first = device(),
    second = device();
  const open = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const status = vi.fn();
  const backend = new ThirdBackend(status, open);
  const task = vi.fn(async (d: ThirdCompute) => {
    if (d === first) throw Error('device lost');
    return 42;
  });
  expect(await backend.dispatch(task)).toBe(42);
  expect(await backend.dispatch(task)).toBe(42);
  expect(open).toHaveBeenCalledTimes(2);
  expect(first.close).toHaveBeenCalledOnce();
  expect(status.mock.calls.flat()).toEqual(['webgpu', 'retrying', 'webgpu']);
  backend.close();
  expect(second.close).toHaveBeenCalledOnce();
});

it('runs the same CPU score after two device failures without further attempts', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const open = vi.fn().mockRejectedValue(Error('unavailable'));
  const status = vi.fn();
  const backend = new ThirdBackend(status, open);
  const grid = { x: 0, y: 0, width: 4, height: 4, total: 16, zone: new Uint8Array(16).fill(1), step: 0.2 };
  const m = { rgba: new Uint8Array(15 * 23 * 4).fill(255) } as Material;
  const p = new Float32Array([0, 0, 0.1, 0.1, 1, 0]);
  const score = backend.scorer(grid, m, 1);
  const expected = await cpuScore(grid, m, 1)(p, 1, 1, 0, 80);
  expect(expected[5]).toBeGreaterThan(0);
  expect(await score(p, 1, 1, 0, 80)).toEqual(expected);
  expect(await score(p, 1, 1, 0, 80)).toEqual(expected);
  expect(open).toHaveBeenCalledTimes(2);
  expect(status.mock.calls.flat()).toEqual(['retrying', 'cpu']);
});

it('retains convex edges and rejects a concave target for half-plane projection', () => {
  const shape = {
    focus: { x: 1, y: 1 },
    polygon: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 2, y: 2 },
      { x: 0, y: 2 }
    ]
  };
  expect(planes(shape as unknown as Shape)).toHaveLength(4);
  shape.polygon[1].y = 0.5;
  expect(planes(shape as unknown as Shape)).toEqual([]);
});
