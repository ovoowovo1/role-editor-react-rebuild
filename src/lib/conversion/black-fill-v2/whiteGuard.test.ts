import { it, expect } from 'vitest';
import type { Pose } from './types';
import { guardWhite } from './whiteGuard';
import { cpuScore as royal } from './royalOptimize';
import { cpuScore as third } from './thirdOptimize';
import type { Material } from './types';

const make = (n: number) => Array.from({ length: n }, (_, x) => ({ x, y: 0, sx: 1, sy: 1, cos: 1, sin: 0 }) as Pose);
it('retries smaller batches when joint removal exposes colour and keeps layer order', async () => {
  const source = make(60);
  const lengths: number[] = [];
  const result = await guardWhite(
    source,
    20,
    async (p, n) => {
      const out = new Float32Array(6 * n);
      lengths.push(n);
      if (n === 53) out[2] = 1;
      for (let i = 0; i < n; i++) out[6 * i + 5] = p[6 * i] === 0 ? 100 : 0;
      return out;
    },
    async () => true
  );
  expect(lengths.slice(0, 6)).toEqual([60, 60, 53, 53, 56, 56]);
  expect(result).toEqual([source[0], ...source.slice(-19)]);
  expect(source.length).toBe(60);
});
it('does not return partially pruned layouts after cancellation', async () => {
  expect(
    await guardWhite(
      make(20),
      10,
      async (_, n) => new Float32Array(6 * n),
      async () => false
    )
  ).toBeNull();
});
for (const [name, score, w, h] of [
  ['royal', royal, 21, 17],
  ['third', third, 15, 23]
] as const) {
  it(name + ' CPU protects the white surface masking colour', async () => {
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) rgba.set(i % w < w / 2 ? [255, 255, 255, 255] : [0, 0, 0, 255], 4 * i);
    const m = { rgba } as Material;
    const g = { x: -3, y: 0, width: 4, height: 4, step: 0.1, total: 16, zone: new Uint8Array(16).fill(1) };
    const f = score(g, m, 2);
    const p = new Float32Array([0, 0, 1, 1, 1, 0, -6, 0, 1, 1, 1, 0]);
    const protectedScore = await f(p, 2, 1, 1, -1);
    expect(protectedScore[5]).toBeGreaterThan(protectedScore[11]);
    expect(protectedScore[2]).toBe(0);
    const exposed = await f(p.slice(6), 1, 1, 1, -1);
    expect(exposed[2]).toBeGreaterThan(0);
  });
}
