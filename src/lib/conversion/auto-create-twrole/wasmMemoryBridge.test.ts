import { expect, it, vi } from 'vitest';
import { readWasmExportedTiles } from './wasmMemoryBridge';
import { loadAutoCreateWasmExports, WasmCollageEngine, type AutoCreateWasmExports } from './wasmCollageEngine';
import type { AutoCreateTwroleSettings } from './contracts';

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
  expect(() => new WasmCollageEngine(wasm, [], new Uint8ClampedArray(4), new Uint8Array(1),
    new Uint8Array(1), 1, 1, 1, {} as AutoCreateTwroleSettings)).toThrow('allocation failed');
  expect(live.size).toBe(0);
  expect(destroy).toHaveBeenCalledTimes(failAt > 4 ? 1 : 0);
});
