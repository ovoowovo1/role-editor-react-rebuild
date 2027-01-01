import type { BlackFillWasmExports } from './wasmExports';

function resolveWasmUrl(): string {
  try {
    return new URL('./wasm/black_fill_wasm.wasm', import.meta.url).href;
  } catch {
    return '';
  }
}

async function loadWasmBytes(): Promise<ArrayBuffer | Uint8Array | null> {
  // Node / Vitest / TSX filesystem loader (prefer direct file read when running under Node)
  const g = globalThis as unknown as { process?: { versions?: { node?: string } } };
  if (g.process?.versions?.node) {
    try {
      const fs = await import(/* @vite-ignore */ 'node:fs');
      const path = await import(/* @vite-ignore */ 'node:path');
      const url = await import(/* @vite-ignore */ 'node:url');
      const dir = path.dirname(url.fileURLToPath(import.meta.url));
      const candidate = path.resolve(dir, 'wasm/black_fill_wasm.wasm');
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate);
      }
    } catch {
      // Fall through to fetch
    }
  }
  // Browser / WebWorker via Vite new URL(..., import.meta.url)
  const wasmUrl = resolveWasmUrl();
  if (typeof fetch === 'function' && wasmUrl && !wasmUrl.startsWith('file://')) {
    try {
      const response = await fetch(wasmUrl);
      if (response.ok) {
        const ct = response.headers?.get('content-type')?.toLowerCase() ?? '';
        if (!ct.includes('text/html')) {
          return await response.arrayBuffer();
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function createBlackFillWasmLoader<TKernel>(
  createKernel: (exports: BlackFillWasmExports) => TKernel
) {
  let wasmEnabled = true;
  let cachedPromise: Promise<TKernel | null> | null = null;
  let cachedKernel: TKernel | null = null;

  return {
    setEnabled(enabled: boolean): void {
      wasmEnabled = enabled;
    },
    isEnabled(): boolean {
      return wasmEnabled;
    },
    getSync(): TKernel | null {
      return wasmEnabled ? cachedKernel : null;
    },
    async ensure(_legacySolidProof?: boolean): Promise<TKernel | null> {
      if (!wasmEnabled) return null;
      if (cachedKernel) return cachedKernel;
      if (typeof WebAssembly !== 'object') return null;
      if (!cachedPromise) {
        cachedPromise = (async () => {
          try {
            const bytes = await loadWasmBytes();
            if (!bytes) {
              cachedPromise = null;
              return null;
            }
            const { instance } = await WebAssembly.instantiate(bytes as BufferSource, {});
            const exports = instance.exports as unknown as BlackFillWasmExports;
            cachedKernel = createKernel(exports);
            return cachedKernel;
          } catch (err) {
            cachedPromise = null;
            console.warn('[BlackFillWasm] Failed to load WASM kernel; falling back to TypeScript.', err);
            return null;
          }
        })();
      }
      return cachedPromise;
    }
  };
}
