// Run with node node_modules/tsx/dist/cli.mjs scripts/whiteSweep.ts [resume|fresh] [third|royal] [U|new|old]
import { build } from 'vite';
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { outline } from '../src/test/blackFillFixtures';
const root = 'reports/white-sweep';
mkdirSync(root, { recursive: true });
const polish = process.env.WHITE_POLISH === '1';
const lastCut = process.env.WHITE_LAST_CUT === '1';
const guard = process.env.WHITE_GUARD === '1';
const steps = process.env.WHITE_STEPS === '1';
const buildDir = root + (lastCut && !guard ? '/prefix600' : polish ? '/polish' : lastCut ? '/lastcut' : steps ? '/steps' : '/worker');
await build({
  configFile: false,
  publicDir: false,
  logLevel: 'error',
  build: {
    outDir: buildDir,
    rollupOptions: {
      input: 'scripts/whiteSweepWorker.ts',
      output: { entryFileNames: 'sweep.js' }
    }
  }
});
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (path === '/atlas.png') return route.fulfill({ path: 'public/assets/gaf/decorations.png' });
    if (path === '/sweep.js' || /^\/assets\/[\w.-]+$/.test(path)) return route.fulfill({ path: buildDir + path });
    return route.abort();
  });
  await page.goto('https://white.test/');
  await page.exposeFunction('saveRow', (name: string, row: any) => {
    const { rows, ...stats } = row;
    writeFileSync(root + '/' + name + '-' + row.budget + '.json', JSON.stringify(row));
    console.log(name, JSON.stringify(stats));
  });
  for (const mode of ['resume', 'fresh'])
    for (const shape of ['U', 'new', 'old'])
      for (const camp of ['third', 'royal'] as const) {
        if ([mode, camp, shape].some((v, i) => process.argv[i + 2] && process.argv[i + 2] !== v)) continue;
        const name =
          [camp, shape, mode].join('-') +
          (lastCut && !guard ? '-prefix600' : polish ? '-polish' : lastCut ? '-lastcut' : guard ? '-guard' : steps ? '-steps' : '');
        const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
        const input =
          shape === 'U'
            ? json('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteConcaveCleanupSeed.json')
            : json('reports/' + camp + '-' + shape + '-999.json');
        const draft = input.draft ?? {
          target: outline(input.target.pins),
          dump: outline(input.dumps[0].pins, 'd'),
          activeZone: 'target'
        };
        const parts = filterPartOptionsByCamp('deco', camp);
        const previous = lastCut ? json(root + '/' + camp + '-' + shape + '-resume-steps-600.json') : null;
        const seed = previous?.valid
          ? previous.rows.map(([code, x, y, scaleX, scaleY, rotation]: [string, number, number, number, number, number]) => ({
              code,
              x,
              y,
              scaleX,
              scaleY,
              rotation
            }))
          : mode === 'fresh'
            ? null
            : shape === 'U'
              ? json('reports/' + camp + 'U3.json').decorations
              : input.decorations.rows.map(([code, x, y, scaleX, scaleY, rotation]: [string, number, number, number, number, number]) => ({
                  code,
                  x,
                  y,
                  scaleX,
                  scaleY,
                  rotation
                }));
        await page.evaluate(
          async ({ draft, parts, camp, seed, name, steps, guard, polish, lastCut }) => {
            const image = new Image();
            image.src = '/atlas.png';
            await image.decode();
            const { width, height } = image;
            const ctx = new OffscreenCanvas(width, height).getContext('2d')!;
            ctx.drawImage(image, 0, 0);
            const rgba = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
            const worker = new Worker('/sweep.js', { type: 'module' });
            try {
              await new Promise<void>((resolve, reject) => {
                worker.onerror = e => reject(Error(e.message));
                worker.onmessage = async ({ data }) => {
                  if (data.error) return reject(Error(data.error));
                  if (data.done) return resolve();
                  await (window as any).saveRow(name, data);
                };
                worker.postMessage({
                  seed,
                  steps,
                  guard,
                  polish,
                  lastCut,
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
                      preferredLayerCount: 999,
                      maxLayerCount: 999,
                      concentrateCyan: camp === 'third',
                      maxLeakRatio: 0.0002
                    }
                  }
                });
              });
            } finally {
              worker.terminate();
            }
          },
          { draft, parts, camp, seed, name, steps, guard, polish, lastCut }
        );
      }
} finally {
  await browser.close();
}
