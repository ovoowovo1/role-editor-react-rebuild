import { describe, expect, it } from 'vitest';
import type { Grid, Pose, Sprite } from './types';
import { BlackFillWasmKernel, ensureBlackFillWasm } from './wasmKernel';

function makeSprite(width = 4, height = 4, rgba?: Uint8Array): Sprite {
  const buf = rgba ?? new Uint8Array(width * height * 4).fill(255);
  return {
    width,
    height,
    originX: -width / 2,
    originY: -height / 2,
    rgba: buf
  };
}

function makeGrid(width = 8, height = 8): Grid {
  const zone = new Uint8Array(width * height).fill(1);
  return {
    x: 0,
    y: 0,
    step: 1,
    width,
    height,
    zone,
    total: width * height
  };
}

describe('BlackFillWasmKernel', () => {
  it('loads the compiled black_fill_wasm binary and exposes a live kernel', async () => {
    const kernel = await ensureBlackFillWasm();
    expect(kernel).toBeInstanceOf(BlackFillWasmKernel);
  });

  it('registers sprites, rejects invalid RGBA lengths, and caches sprite IDs', async () => {
    const kernel = await ensureBlackFillWasm();
    expect(kernel).not.toBeNull();
    const sprite = makeSprite(4, 4);
    const id1 = kernel!.ensureSprite(sprite);
    const id2 = kernel!.ensureSprite(sprite);
    expect(id1).toBe(id2);
    expect(id1).toBeGreaterThanOrEqual(0);

    const badSprite = makeSprite(4, 4, new Uint8Array(10));
    expect(() => kernel!.ensureSprite(badSprite)).toThrow(RangeError);
  });

  it('registers and releases grids, composites poses, and validates coverage', async () => {
    const kernel = await ensureBlackFillWasm();
    expect(kernel).not.toBeNull();
    const sprite = makeSprite(
      4,
      4,
      new Uint8Array(4 * 4 * 4).map((_, i) => (i % 4 === 3 ? 255 : 0))
    );
    const grid = makeGrid(8, 8);
    const gridKey = { id: 'test-grid' };

    const gridId = kernel!.ensureGrid(gridKey, grid);
    expect(gridId).toBeGreaterThanOrEqual(0);
    // Repeated ensureGrid with same key returns cached ID
    expect(kernel!.ensureGrid(gridKey, grid)).toBe(gridId);

    const pose: Pose<Sprite> = {
      m: sprite,
      x: 4,
      y: 4,
      sx: 2,
      sy: 2,
      deg: 0,
      cos: 1,
      sin: 0
    };

    const dst = new Uint8Array(grid.width * grid.height * 4);
    expect(() => kernel!.composite([pose], grid, new Uint8Array(4))).toThrow(RangeError);
    kernel!.composite([pose], grid, dst);

    let opaqueCount = 0;
    for (let i = 3; i < dst.length; i += 4) {
      if (dst[i] > 128) opaqueCount += 1;
    }
    expect(opaqueCount).toBeGreaterThan(0);

    const outMask = new Uint8Array(grid.zone.length);
    expect(() => kernel!.validateStack([pose], grid, 20, undefined, new Uint8Array(2))).toThrow(RangeError);
    const metrics = kernel!.validateStack([pose], grid, 20, undefined, outMask);
    expect(metrics).not.toBeNull();
    expect(metrics!.coveredRatio).toBeGreaterThan(0);
    expect(metrics!.leakRatio).toBe(0);

    kernel!.releaseGrid(grid);
    kernel!.releaseGrid(gridKey);
    // Releasing an already released key is a safe no-op
    expect(() => kernel!.releaseGrid(gridKey)).not.toThrow();
  });
});
