import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const colorBlockApiProxyTarget = process.env.COLOR_BLOCK_API_PROXY_TARGET ?? 'http://127.0.0.1:8787';
const apiProxy = {
  '/api/color-block-presets': {
    target: colorBlockApiProxyTarget,
    changeOrigin: true
  },
  '/api/collab': {
    target: colorBlockApiProxyTarget,
    changeOrigin: true,
    ws: true
  }
};

/** A URL stub may ship with the loader, but the actual timelines must not. */
function guardWeaponRuntimeBoundary(): Plugin {
  const dataName = 'gafWeaponRuntimeManifest.json';
  return {
    name: 'guard-weapon-runtime-boundary',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const weaponAsset = Object.values(bundle).find((entry) =>
          entry.type === 'asset' && /(?:^|\/)gafWeaponRuntimeManifest-[\w-]+\.json$/.test(entry.fileName)
        );
        if (!weaponAsset) this.error('Expected a separate hashed GAF weapon JSON asset.');
        const assetBaseName = weaponAsset.fileName.split('/').pop()!;
        for (const entry of Object.values(bundle)) {
          if (entry.type !== 'chunk') continue;
          const modules = Object.keys(entry.modules).map((id) => id.replace(/\\/g, '/'));
          for (const id of modules) {
            const [source, query = ''] = id.split('?');
            if (source.endsWith(`/generated/${dataName}`) && !new URLSearchParams(query).has('url')) {
              this.error(`Weapon runtime data is embedded in ${entry.fileName}; use the on-demand URL loader.`);
            }
          }
          if (entry.code.includes(assetBaseName) && !modules.some((id) => id.endsWith('/weaponRuntimeManifest.ts'))) {
            this.error(`Only the deferred weapon runtime loader may reference the JSON asset (${entry.fileName}).`);
          }
        }
      }
    }
  };
}

function guardRoleImportClientBoundary(): Plugin {
  return {
    name: 'guard-role-import-client-boundary',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const visited = new Set<string>();
        const visit = (fileName: string): void => {
          if (visited.has(fileName)) return;
          visited.add(fileName);
          const entry = bundle[fileName];
          if (!entry || entry.type !== 'chunk') return;
          const ids = Object.keys(entry.modules).map((id) => id.replace(/\\/g, '/'));
          if (ids.some((id) => id.endsWith('/roleSerializationImport.ts') ||
                              id.endsWith('/rolePayloadDecoder.ts') ||
                              id.includes('/node_modules/pako/'))) {
            this.error(`Worker import success must not statically load the main-thread role parser (${fileName}).`);
          }
          for (const dependency of entry.imports) visit(dependency);
        };
        const client = Object.values(bundle).find((entry) => entry.type === 'chunk' &&
          Object.keys(entry.modules).some((id) => id.replace(/\\/g, '/').endsWith('/roleImportClient.ts')));
        if (!client) this.error('Expected a role import Worker client chunk.');
        visit(client.fileName);
      }
    }
  };
}

const testing = process.env.PLAYWRIGHT_VITE === '1';

export default defineConfig({
  // Keep test dependency optimization independent of a running editor.
  cacheDir: testing ? 'node_modules/.vite-playwright' : undefined,
  plugins: [react(), guardWeaponRuntimeBoundary(), guardRoleImportClientBoundary()],
  build: {
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        batchRender: fileURLToPath(new URL('./batch-render.html', import.meta.url))
      },
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('src/generated/gafRuntimeManifest.json')) return 'gaf-runtime';
          if (normalized.includes('src/generated/gafManifest.json')) return 'gaf-metadata';
          if (!normalized.includes('node_modules/')) return;
          if (normalized.includes('node_modules/chart.js/')) return 'chart-vendor';
          if (normalized.includes('node_modules/react/') || normalized.includes('node_modules/react-dom/')) return 'react-vendor';
          if (normalized.includes('node_modules/pixi.js/')) return 'pixi-vendor';
          if (normalized.includes('node_modules/pako/')) return 'codec-vendor';
          if (/node_modules\/(yjs|lib0|y-protocols)\//.test(normalized)) return 'collab-vendor';
        }
      }
    }
  },
  optimizeDeps: testing ? { entries: ['index.html', 'batch-render.html'] } : undefined,
  server: {
    ...(testing ? { watch: null, hmr: false } : {}),
    host: '0.0.0.0',
    port: 5173,
    proxy: apiProxy
  },
  preview: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    proxy: apiProxy
  }
});
