// After vite build, run with tsx scripts/testRoyalBrowser.ts <diagnostics.json> <webgpu|cpu|loss|replay> [dist] [output.json] [royal|third]
import { chromium } from 'playwright';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildBlackAreaFillDiagnostics, stringifyDiagnostics } from '../src/lib/conversion/blackAreaFillDiagnostics';
import type { BlackFillV2Result } from '../src/lib/conversion/black-fill-v2/types';
import { outline } from '../src/test/blackFillFixtures';
import { filterPartOptionsByCamp } from '../src/mock/options';
import type { PrecisionOutput } from '../src/workers/precisionFill.worker';

const [file, mode, root = 'dist'] = process.argv.slice(2);
if (!['webgpu', 'cpu', 'loss', 'replay', 'resume'].includes(mode)) throw Error('Choose webgpu, cpu, replay, resume or loss');
const limit = Number(process.env.WHITE_LAYER_LIMIT ?? 500);
if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw Error('Invalid WHITE_LAYER_LIMIT');
const budgetOptions = {
  preferredLayerCount: limit === Infinity ? 'infinity' : limit,
  whiteLimit: limit === Infinity ? 'infinity' : limit,
  unlimitedBudget: limit === Infinity
};
const measureMs = Number(process.env.WHITE_MEASURE_MS ?? 0);
const rounds = Number(process.env.WHITE_TEST_ROUNDS ?? 4);
const input = JSON.parse(readFileSync(file, 'utf8'));
const camp = process.argv[6] === 'third' ? 'third' : 'royal';
const draft = input.draft ?? {
  target: outline(input.target.pins),
  dump: outline(input.dumps[0].pins, 'd'),
  activeZone: 'target' as const
};
const assets = join(root, 'assets');
const worker = readdirSync(assets).find(f => /^precisionFill\.worker-.*\.js$/.test(f))!;
const parts = filterPartOptionsByCamp('deco', camp);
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
  await page.goto('https://royal-fill.test/');
  // Preserve the best verified preview for diagnosis even if the 99% gate
  // fails. Keep it separate from the file reserved for successful runs.
  if (process.argv[5])
    await page.exposeFunction('recordWhitePreview', (result: BlackFillV2Result) => {
      const report = buildBlackAreaFillDiagnostics({
        draft,
        whiteCamp: camp,
        options: {
          ...input.options,
          blackThreshold: 16,
          minDecoScale: 0.05,
          maxLeakPercent: 0.02,
          ...budgetOptions,
          concentrateCyan: camp === 'third',
          precision: undefined
        },
        result
      });
      writeFileSync(process.argv[5] + '.preview.json', stringifyDiagnostics(report));
    });
  const result = await page.evaluate(
    async ({ worker, parts, draft, mode, rows, camp, rounds, measureMs, limit }) => {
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
      return new Promise<BlackFillV2Result>((resolve, reject) => {
        let last = '',
          retry = false,
          paused = false,
          covered = 0;
        let snapshot: BlackFillV2Result | undefined;
        if (measureMs > 0)
          setTimeout(() => {
            w.terminate();
            if (snapshot) resolve(snapshot);
            else reject(Error('No validated preview within allotted time'));
          }, measureMs);
        const timeout = setTimeout(() => reject(Error('White fill timed out')), 900000);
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
          if (data.best) {
            const b = data.best;
            console.log('preview', b.coveredRatio, b.leakSamples, JSON.stringify(data.stats.whiteSearch));
            if (
              !b.verification ||
              b.verification.covered < covered ||
              b.spillSamples ||
              b.leakRatio > 0.0002 ||
              b.decorations.length > limit ||
              b.decorations.some(d => d.code !== (camp === 'royal' ? 'royal_deco_47' : 'third_deco_45'))
            )
              return reject(Error('Invalid preview'));
            covered = b.verification.covered;
            snapshot = b;
            void (window as any).recordWhitePreview?.(b);
          }
          if (data.best && !paused) {
            paused = true;
            w.postMessage({ control: 'pause' });
            setTimeout(() => w.postMessage({ control: 'resume' }), 200);
          }
          if ((data.stats.whiteSearch?.round ?? 0) > rounds || thirdGpu === 'fallback')
            return reject(Error('Failed coverage gate ' + JSON.stringify(data.stats.whiteSearch)));
          if (!data.best || (mode !== 'replay' && thirdGpu !== 'accepted')) return;
          const b = data.best;
          if (
            (mode === 'loss' && !retry) ||
            (mode !== 'replay' && thirdDevice !== (mode === 'cpu' ? 'cpu' : 'webgpu')) ||
            b.decorations.some(d => d.code !== (camp === 'royal' ? 'royal_deco_47' : 'third_deco_45'))
          )
            return reject(Error('Unexpected path or material'));
          clearTimeout(timeout);
          w.terminate();
          resolve(b);
        };
        const resumeDecorations = rows?.map(([code, x, y, scaleX, scaleY, rotation]: [string, number, number, number, number, number], i: number) => ({
          id: String(i),
          assetId: parts.find(p => p.code === code)!.id,
          code,
          name: code,
          x,
          y,
          scaleX,
          scaleY,
          rotation,
          visible: true,
          opacity: 1
        }));
        w.postMessage({
          resumeDecorations,
          request: {
            draft,
            parts,
            whiteCamp: camp,
            atlas: { width, height, rgba },
            mode: 'search',
            options: {
              precisionSearch: true,
              blackThreshold: 16,
              minDecoScale: 0.05,
              positionRange: 60,
              targetCoverage: 1,
              preferredLayerCount: limit,
              maxLayerCount: limit === Infinity ? undefined : limit,
              concentrateCyan: camp === 'third',
              maxLeakRatio: 0.0002
            }
          }
        });
      });
    },
    {
      worker,
      parts,
      draft,
      mode,
      camp,
      rounds,
      measureMs,
      limit,
      rows: mode === 'replay' || mode === 'resume' ? input.decorations.rows : undefined
    }
  );
  const v = result.verification!;
  const full = v.fullCovered! / (v.total + (v.excludedBoundary ?? 0));
  console.log({
    count: result.decorations.length,
    verification: v,
    full,
    ratio: result.coveredRatio,
    leaks: result.leakSamples,
    spill: result.spillSamples
  });
  if (
    result.decorations.length > limit ||
    (!measureMs && result.coveredRatio < 0.99) ||
    result.spillSamples ||
    result.leakRatio > 0.0002 ||
    v.scale !== 8 ||
    v.total <= 0 ||
    !Number.isFinite(full) ||
    full > 1 ||
    v.fullCovered! < v.covered
  )
    throw Error('Incorrect fill');
  if (
    mode === 'replay' &&
    (v.covered !== input.result.verification.covered || v.fullCovered !== input.result.verification.fullCovered || v.total !== input.result.verification.total)
  )
    throw Error('Replay mismatch');
  if (process.argv[5]) {
    const report = buildBlackAreaFillDiagnostics({
      draft,
      whiteCamp: camp,
      options: {
        ...input.options,
        blackThreshold: 16,
        minDecoScale: 0.05,
        maxLeakPercent: 0.02,
        ...budgetOptions,
        concentrateCyan: camp === 'third',
        precision: undefined
      },
      result
    });
    writeFileSync(process.argv[5] + (measureMs ? '.timed.json' : ''), stringifyDiagnostics(report));
  }
} finally {
  await browser.close();
}
