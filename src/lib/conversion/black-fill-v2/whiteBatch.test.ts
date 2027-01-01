import { describe, expect, it } from 'vitest';
import type { Grid, Pose } from './types';
import { batchDelta } from './whiteBatch';

const grid = { x: 0, y: 0, width: 1, height: 1, step: 1, zone: new Uint8Array([1]) } as Grid;
function sprite(red: number, x = 0.5) {
  return {
    x,
    y: 0.5,
    sx: 1,
    sy: 1,
    cos: 1,
    sin: 0,
    m: {
      width: 1,
      height: 1,
      originX: -0.5,
      originY: -0.5,
      part: { code: 'third_deco_45' },
      rgba: new Uint8Array([red, 255, 255, 255])
    }
  } as Pose;
}
describe('white batch screening', () => {
  it('scores independent changes over the original layers', async () => {
    const white = sprite(255),
      cyan = sprite(0),
      away = sprite(255, 10);
    expect(await batchDelta([white, cyan], [away, white], grid, 1, 0)).toEqual(new Int32Array([-1, 1, 1, 0, 0, 0]));
    expect(await batchDelta([cyan], [white], grid, 1, 0)).toEqual(new Int32Array([1, -1, -1]));
  });
  it('skips excluded cells and respects cancellation', async () => {
    const a = [sprite(255)],
      b = [sprite(0)];
    expect(await batchDelta(a, b, { ...grid, zone: new Uint8Array(1) }, 1, 0)).toEqual(new Int32Array(3));
    expect(await batchDelta(a, b, grid, 1, 0, undefined, async () => false)).toBeNull();
    await expect(batchDelta(a, b, grid, 5, 0)).rejects.toThrow('Invalid batch');
  });
});
