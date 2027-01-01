import { chromium } from 'playwright';
import { createServer } from 'vite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import * as Y from 'yjs';
import { makeEditorSmokeRole } from '../e2e/editorSmoke.helpers.ts';
import { getRoleYRoots, replaceYDocFromRole } from '../src/lib/collab/roleYjsSchema.ts';

const role = makeEditorSmokeRole(1);
role.decorations = Array.from({ length: 3000 }, (_, i) => ({
  ...role.decorations[0],
  id: 'cache-bench-' + i,
  x: i % 31
}));
const doc = new Y.Doc();
replaceYDocFromRole(doc, role);
const base = Y.encodeStateAsUpdate(doc);
const journal = [];
doc.on('update', delta => journal.push([...delta]));
const layer = getRoleYRoots(doc).decorations.get('cache-bench-0');
for (let i = 1; i <= 32; i++) layer.set('x', i);
doc.destroy();

const server = await createServer({
  configFile: false,
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 18926, strictPort: true },
  plugins: [
    {
      name: 'cache-restore-benchmark',
      configureServer(vite) {
        vite.middlewares.use('/cache-benchmark', (_, response) => {
          response.setHeader('Content-Type', 'text/html');
          response.end('<!doctype html><title>Cache restore benchmark</title>');
        });
      }
    }
  ]
});
let browser;
try {
  await server.listen();
  const chrome = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser = await chromium.launch({ executablePath: existsSync(chrome) ? chrome : undefined });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:18926/cache-benchmark');
  await page.evaluate(
    async ({ base, journal }) => {
      const storage = await import('/src/lib/collab/indexedDbStore.ts');
      await storage.saveCollabRoomState('restore-benchmark', Uint8Array.from(base));
      for (const delta of journal) {
        if (!(await storage.appendCollabRoomUpdate('restore-benchmark', Uint8Array.from(delta)))) {
          throw new Error('Unable to write benchmark journal');
        }
      }
      window.restoreCache = (await import('/src/lib/collab/roomCacheWriter.ts')).restoreCollabRoomCache;
    },
    { base: [...base], journal }
  );

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
  const result = [];
  const order = ['main', 'worker', ...Array.from({ length: 4 }, () => ['main', 'worker', 'worker', 'main']).flat()];
  for (const [trial, mode] of order.entries()) {
    const initial = await metrics();
    const sample = await page.evaluate(async mode => {
      const NativeWorker = window.Worker;
      let completed = 0;
      window.Worker = class extends NativeWorker {
        constructor(...args) {
          if (mode === 'main') throw new Error('Benchmark main-thread fallback');
          super(...args);
          this.addEventListener('message', event => {
            if (event.data instanceof Uint8Array) completed++;
          });
        }
      };
      try {
        const started = performance.now();
        const bytes = await window.restoreCache('restore-benchmark');
        return { wallMs: performance.now() - started, bytes: bytes?.byteLength ?? 0, completed };
      } finally {
        window.Worker = NativeWorker;
      }
    }, mode);
    const end = await metrics();
    if (!sample.bytes || sample.completed !== Number(mode === 'worker')) throw new Error('Unexpected restore path');
    if (trial >= 2) result.push({ mode, ...sample, mainTaskMs: 1000 * (end.TaskDuration - initial.TaskDuration) });
  }
  const median = input => {
    const ordered = [...input].sort((a, b) => a - b);
    return (ordered[ordered.length / 2 - 1] + ordered[ordered.length / 2]) / 2;
  };
  const summary = Object.fromEntries(
    ['main', 'worker'].map(mode => {
      const rows = result.filter(row => row.mode === mode);
      return [mode, { wallMs: median(rows.map(x => x.wallMs)), mainTaskMs: median(rows.map(x => x.mainTaskMs)) }];
    })
  );
  mkdirSync('reports/collab-receive', { recursive: true });
  writeFileSync(
    'reports/collab-receive/cache.json',
    JSON.stringify(
      {
        layers: role.decorations.length,
        snapshotBytes: base.length,
        journalUpdates: journal.length,
        chrome: browser.version(),
        summary,
        result
      },
      null,
      2
    ) + '\n'
  );
  console.log(summary);
} finally {
  try {
    await browser?.close();
  } finally {
    await server.close();
  }
}
