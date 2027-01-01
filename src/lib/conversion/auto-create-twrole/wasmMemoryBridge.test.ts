import { expect, it, vi } from 'vitest';
import type { AutoCreateTwroleSettings } from './contracts';
import { type AutoCreateWasmExports, loadAutoCreateWasmExports, WasmCollageEngine } from './wasmCollageEngine';
import { readWasmExportedTiles, restoreWasmEngineState } from './wasmMemoryBridge';

it('shares in-flight loads but retries a temporary download failure on the next job', async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', fetcher);
  try {
    const first = loadAutoCreateWasmExports();
    expect(loadAutoCreateWasmExports()).toBe(first);
    expect(await first).toBeNull();
    expect(await loadAutoCreateWasmExports()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    warn.mockRestore();
  }
});

function fakeEngine(failAt: number) {
  const live = new Map<number, number>();
  let calls = 0;
  const destroy = vi.fn();
  const wasm = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    wasm_alloc(size: number) {
      if (++calls === failAt) throw new Error('allocation failed');
      const ptr = calls * 256;
      live.set(ptr, size);
      return ptr;
    },
    wasm_dealloc(ptr: number, size: number) {
      expect(live.get(ptr)).toBe(size);
      live.delete(ptr);
    },
    engine_create: () => 42,
    engine_finalize_init() {},
    engine_destroy: destroy
  } as unknown as AutoCreateWasmExports;
  return { wasm, live, destroy };
}

it('releases tile IDs if allocating parameters fails', () => {
  const { wasm, live } = fakeEngine(2);
  expect(() => readWasmExportedTiles(wasm, 42, 1, () => null)).toThrow('allocation failed');
  expect(live.size).toBe(0);
});

it.each([2, 3, 4, 5, 6, 7])('cleans up a partial engine on allocation %i', failAt => {
  const { wasm, live, destroy } = fakeEngine(failAt);
  expect(
    () => new WasmCollageEngine(wasm, [], new Uint8ClampedArray(4), new Uint8Array(1), new Uint8Array(1), 1, 1, 1, {} as AutoCreateTwroleSettings)
  ).toThrow('allocation failed');
  expect(live.size).toBe(0);
  expect(destroy).toHaveBeenCalledTimes(failAt > 4 ? 1 : 0);
});

it('zeroes omitted source statistics even when the allocator returns dirty memory', () => {
  const { wasm, live } = fakeEngine(-1);
  new Uint8Array(wasm.memory.buffer).fill(255);
  wasm.engine_restore_memory = (_engine, n, counts, floats, colors, keys) => {
    expect([n, colors, keys]).toEqual([2, 0, 0]);
    expect([...new Int32Array(wasm.memory.buffer, counts, 4)]).toEqual([3, 1, 0, 0]);
    expect([...new Float64Array(wasm.memory.buffer, floats, 4)]).toEqual([0.5, 0.25, 0, 0]);
  };
  wasm.engine_restore_tiles = (_engine, count, ids, params) => {
    expect([count, ids, params]).toEqual([0, 0, 0]);
    return 1;
  };
  wasm.engine_set_rng = vi.fn();
  expect(
    restoreWasmEngineState(
      wasm,
      42,
      [{ code: 'known' }, { code: 'missing' }],
      {
        version: 1,
        color_stats: {},
        source_stats: { known: { trials: 3, accepted: 1, gain_sum: 0.5, ema_gain: 0.25 } }
      },
      [],
      { accepted: 0, rejected: 0, pruned: 0, replaced: 0, rngState: 1, rngSpareNormal: null }
    )
  ).toBe(true);
  expect(live.size).toBe(0);
});
