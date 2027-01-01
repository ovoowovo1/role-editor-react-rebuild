// After vite build, run with tsx scripts/testThirdBrowser.ts <diagnostics.json> <webgpu|cpu|loss> [dist]
import { chromium } from 'playwright';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { outline } from '../src/test/blackFillFixtures';
import { filterPartOptionsByCamp } from '../src/mock/options';
import type { PrecisionOutput } from '../src/workers/precisionFill.worker';

const [file, mode, root = 'dist'] = process.argv.slice(2);
if (!['webgpu', 'cpu', 'loss'].includes(mode)) throw Error('Choose webgpu, cpu or loss');
const input = JSON.parse(readFileSync(file, 'utf8'));
const draft = {
  target: outline(input.target.pins),
  dump: outline(input.dumps[0].pins, 'd'),
  activeZone: 'target' as const
};
const assets = join(root, 'assets');
const worker = readdirSync(assets).find(f => /^precisionFill\.worker-.*\.js$/.test(f))!;
const parts = filterPartOptionsByCamp('deco', 'third');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage();
  page.on('console', m => console.log(m.text()));
  // Serve only the static worker, the atlas and WASM. Reject all API requests.
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (path === '/assets/' + worker) {
      const hook =
        mode === 'cpu'
          ? "Object.defineProperty(navigator,'gpu',{value:undefined});"
          : mode === 'loss'
            ? `
          const original=GPUDevice.prototype.createComputePipelineAsync;
          let dropped=false;
          GPUDevice.prototype.createComputePipelineAsync=function(opts){
            if(!dropped && opts.compute.entryPoint==='render'){dropped=true; this.destroy()}
            return original.call(this,opts);
          };
        `
            : '';
      return route.fulfill({ contentType: 'text/javascript', body: hook + readFileSync(join(assets, worker), 'utf8') });
    }
    if (/^\/assets\/[\w-]+\.wasm$/.test(path)) return route.fulfill({ path: join(root, path), contentType: 'application/wasm' });
    if (path === '/atlas.png') return route.fulfill({ path: join(assets, 'gaf/decorations.png'), contentType: 'image/png' });
    throw Error('Unexpected network request: ' + path);
  });
  await page.goto('https://third-fill.test/');
  const result = await page.evaluate(
    async ({ worker, parts, draft, mode }) => {
      const image = new Image();
      image.src = '/atlas.png';
      await image.decode();
      const { width, height } = image;
      const surface = new OffscreenCanvas(width, height);
      const ctx = surface.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const rgba = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
      const w = new Worker('/assets/' + worker, { type: 'module' });
      const start = performance.now();
      return new Promise<{ count: number; total: number; ratio: number; leaks: number; spill: number }>((resolve, reject) => {
        let last = '',
          retry = false,
          paused = false;
        const timeout = setTimeout(() => reject(Error('Third fill timed out')), 900000);
        w.onerror = e => reject(Error(e.message));
        w.onmessage = ({ data }: MessageEvent<PrecisionOutput>) => {
          if ('error' in data) return reject(Error(data.error));
          const { thirdDevice, thirdGpu } = data.stats;
          const state = [thirdDevice, thirdGpu, data.best?.decorations.length].join('/');
          if (state !== last) {
            console.log(state, Math.round(performance.now() - start));
            last = state;
          }
          if (thirdDevice === 'retrying') retry = true;
          if (data.best && !paused) {
            paused = true;
            w.postMessage({ control: 'pause' });
            setTimeout(() => w.postMessage({ control: 'resume' }), 200);
          }
          if (thirdGpu === 'fallback') return reject(Error('Failed coverage gate'));
          if (thirdGpu !== 'accepted' || !data.best) return;
          const b = data.best;
          if ((mode === 'loss' && !retry) || thirdDevice !== (mode === 'cpu' ? 'cpu' : 'webgpu') || b.decorations.some(d => d.code !== 'third_deco_45'))
            return reject(Error('Unexpected path or material'));
          clearTimeout(timeout);
          w.terminate();
          resolve({
            count: b.decorations.length,
            total: b.verification!.total,
            ratio: b.coveredRatio,
            leaks: b.leakSamples,
            spill: b.spillSamples
          });
        };
        w.postMessage({
          request: {
            draft,
            parts,
            whiteCamp: 'third',
            atlas: { width, height, rgba },
            mode: 'search',
            options: {
              precisionSearch: true,
              blackThreshold: 16,
              minDecoScale: 0.05,
              positionRange: 60,
              targetCoverage: 1,
              preferredLayerCount: Infinity,
              concentrateCyan: true,
              maxLeakRatio: 0.0002
            }
          }
        });
      });
    },
    { worker, parts, draft, mode }
  );
  console.log(result);
  if (result.count > 999 || result.ratio < 0.99 || result.spill || result.total !== input.result.verification.total) throw Error('Incorrect fill');
} finally {
  await browser.close();
}
