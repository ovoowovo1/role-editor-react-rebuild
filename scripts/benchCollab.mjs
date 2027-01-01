import { build } from 'vite';
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, posix, relative, resolve } from 'node:path';
import { startCollabTestServer } from '../e2e/collabTestServer.ts';
import { percentile } from './lib/benchStats.ts';
import {
  DEFAULT_COLLAB_BENCH_API_PORT,
  DEFAULT_COLLAB_BENCH_PREVIEW_PORT,
  importRoleAndCreateRoom,
  makeBenchCollabRole,
  readCliArg,
  resolveChromeLaunchOptions,
  startCollabPreview,
  waitMs
} from './lib/collabBenchHarness.mjs';

const staticCacheDisabled = process.argv.includes('--without-static-cache');
const base = readCliArg(process.argv, '--base', '865e9e0');
const folder = process.env.COLLAB_BENCH_DIR ?? (process.argv.includes('--after') ? 'reports/collab-followup' : 'reports/collab');
mkdirSync(folder, { recursive: true });
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20 });
const changed = new Set(git('diff', '--name-only', base, '--', 'src').trim().split(/\r?\n/));
const baseFiles = new Set(git('ls-tree', '-r', '--name-only', base, '--', 'src').trim().split(/\r?\n/));

function resolveBaseImport(source, importer) {
  if (!importer || !source.startsWith('.')) return null;
  const importerPath = relative(process.cwd(), importer).replaceAll('\\', '/');
  if (!importerPath.startsWith('src/')) return null;
  const basePath = posix.normalize(posix.join(dirname(importerPath), source));
  const candidates = /\.[a-z0-9]+$/i.test(basePath) ? [basePath] : [`${basePath}.ts`, `${basePath}.tsx`, `${basePath}/index.ts`, `${basePath}/index.tsx`];
  const matched = candidates.find(candidate => baseFiles.has(candidate));
  return matched && !existsSync(matched) ? resolve(process.cwd(), matched) : null;
}

// Instrument only the two isolated production builds, never dist or the dev server.
async function compile(version) {
  const outDir = 'node_modules/.cache/collab-' + version;
  const hooks = [
    ['EditorShell.tsx', 'function EditorShell() {', 'shell'],
    ['LayerList.tsx', '}: LayerListProps, ref) {', 'list'],
    ['peerSelectionGlow.ts', '  const depth = new Map(selected.map(id => [id, 1]));', 'glows'],
    ['remoteDrag.ts', 'new Map(role.decorations.map(layer => [layer.id, layer]));', 'lookups'],
    ['decorationHitIndex.ts', 'const orderById = new Map<string, number>();', 'indices'],
    ['stageApplicationLifecycle.ts', 'app.render();', 'renders']
  ];
  const seen = new Set();
  await build({
    logLevel: 'error',
    build: { outDir },
    plugins: [
      {
        name: 'collab-bench',
        enforce: 'pre',
        resolveId(source, importer) {
          if (version === 'before') return resolveBaseImport(source, importer);
        },
        load(id) {
          if (version !== 'before') return null;
          const path = relative(process.cwd(), id).replaceAll('\\', '/');
          if (path.startsWith('src/') && !existsSync(id) && baseFiles.has(path)) {
            return git('show', base + ':' + path);
          }
        },
        transform(code, id) {
          const path = relative(process.cwd(), id).replaceAll('\\', '/');
          if (!path.startsWith('src/') || !/\.tsx?$/.test(path)) return;
          if (version === 'before' && changed.has(path) && existsSync(id)) {
            code = git('show', base + ':' + path);
          }
          for (const [file, anchor, name] of hooks) {
            const matchesFile = path.endsWith('/' + file) || (version === 'before' && file === 'LayerList.tsx' && path.endsWith('/LayerListFixed.tsx'));
            if (!matchesFile || !code.includes(anchor)) continue;
            seen.add(name);
            code = code.replace(anchor, anchor + ' window.probe.' + name + '++;' + (name === 'renders' ? ' window.painted();' : ''));
          }
          if (path.endsWith('/collabPresenceOverlay.ts')) {
            code = code.replace('node.style.transform =', 'window.probe.cursors++; window.painted(true); node.style.transform =');
          }
          return code.replace('sceneRef.current = scene;', 'sceneRef.current = window.scene = scene;');
        }
      }
    ]
  });
  if (seen.size !== hooks.length) throw Error('Missing probes: ' + hooks.filter(h => !seen.has(h[2])));
  return startCollabPreview(outDir);
}

function probes() {
  const now = () => performance.timeOrigin + performance.now();
  let pending = false;
  window.reset = () => {
    pending = false;
    window.probe = {
      cursors: 0,
      shell: 0,
      list: 0,
      glows: 0,
      lookups: 0,
      indices: 0,
      renders: 0,
      sent: [],
      received: [],
      paints: [],
      frames: [],
      long: [],
      positions: []
    };
  };
  window.reset();
  window.painted = cursor => {
    if (cursor && window.waitForDrag) return;
    if (window.waitForDrag) window.probe.positions.push(window.scene?.remoteDragPositions?.values().next().value?.x);
    if (pending) window.probe.paints.push([window.probe.received.length - 1, now()]);
    pending = false;
  };
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) window.probe.long.push(entry.duration);
  }).observe({ entryTypes: ['longtask'] });
  let last = performance.now();
  function tick(t) {
    window.probe.frames.push(t - last);
    last = t;
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', e => {
        const type = new Uint8Array(e.data)[0];
        if (type === 1 || type === 3 || type === 4) {
          window.probe.received.push([e.data.byteLength, now()]);
          pending = true;
        }
      });
    }
    get bufferedAmount() {
      return window.queue ?? super.bufferedAmount;
    }
    send(data) {
      if (data[0] === 1 || data[0] === 3 || data[0] === 5) window.probe.sent.push([data.byteLength, now()]);
      if (data[0] === 0) window.probe.sync = (window.probe.sync ?? 0) + data.byteLength;
      super.send(data);
    }
  };
}

const bytes = packets => packets.reduce((sum, [size]) => sum + size, 0);
const wait = waitMs;
const reset = p => p.evaluate(() => window.reset());

async function scenario(browser, version, n, users, slow, rows) {
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(20000);
  await ctx.addInitScript(probes);
  const origin = `http://127.0.0.1:${DEFAULT_COLLAB_BENCH_PREVIEW_PORT}/`;
  await ctx.route('**/*', r => (r.request().url().startsWith(origin) ? r.continue() : r.abort()));
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const errors = [];
  ctx.on('pageerror', error => errors.push(error.message));
  const role = makeBenchCollabRole(n, i => 'deco_00000000-0000-4000-8000-' + String(i).padStart(12, '0'));
  const id = role.decorations[0].id;
  const { url, badge } = await importRoleAndCreateRoom(a, origin, role, 'perf.json', id);
  const join = async p => {
    await p.goto(url);
    await p.getByTestId('layer-row-' + id).waitFor();
  };
  await join(b);
  for (let i = 2; i < users; i++) await join(await ctx.newPage());
  const cdp = await ctx.newCDPSession(b);
  if (process.argv.includes('--receive-foreground')) await b.bringToFront();
  else await a.bringToFront();
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    return (await metrics()).JSHeapUsedSize;
  };
  const box = await a.locator('.pixi-host canvas').first().boundingBox();
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await badge.click();
  await b.getByTestId('layer-peer-badge-' + id).waitFor();
  await a.mouse.move(x, y);
  await wait(400);
  const memory = [await heap()];
  for (const mode of staticCacheDisabled ? ['single'] : ['single', 'idle', 'cursor', 'all']) {
    if (mode === 'idle' && n > 1) {
      await a.keyboard.press('Control+a');
      await wait(400);
    }
    const drag = mode === 'single' || mode === 'all';
    for (let trial = 0; trial <= 3; trial++) {
      await a.mouse.move(x, y);
      await wait(100);
      await reset(a);
      if (drag) {
        await a.mouse.down();
        await a.mouse.move(x + 10, y + 4);
        await b.waitForFunction(count => window.scene?.remoteDragPositions?.size === count, mode === 'single' ? 1 : n);
      }
      await wait(100);
      const startBytes = await a.evaluate(() => window.probe.sent.reduce((s, [v]) => s + v, 0));
      await b.evaluate(drag => {
        window.waitForDrag = drag;
      }, drag);
      await Promise.all([reset(a), reset(b)]);
      const t0 = await metrics();
      const duration = trial ? 1000 : 300;
      const started = performance.now();
      if (mode === 'idle') await wait(duration);
      else
        for (let i = 1; i <= (trial ? 15 : 5); i++) {
          if (slow)
            await a.evaluate(
              value => {
                window.queue = value;
              },
              i % 5 ? 96000 : 0
            );
          await a.mouse.move(x + i * 2, y + 9 * Math.sin(i / 5));
          await wait(Math.max(0, i * 33 + started - performance.now()));
        }
      if (slow)
        await a.evaluate(() => {
          window.queue = undefined;
        });
      const end = await metrics();
      const dt = end.Timestamp - t0.Timestamp;
      const [sent, peer] = await Promise.all([a.evaluate(() => window.probe.sent), b.evaluate(() => window.probe)]);
      const { received, paints, frames, long, shell, list, glows, lookups, indices, renders } = peer;
      const latencies = paints.flatMap(([i, t]) => (sent[i]?.[0] === received[i][0] && t >= sent[i][1] ? [t - sent[i][1]] : []));
      let endBytes = 0,
        syncBytes = 0,
        commitMs = 0;
      if (drag) {
        await reset(a);
        const releaseStart = performance.now();
        await a.mouse.up();
        await b.waitForFunction(() => !window.scene.remoteDragPositions?.size);
        const release = await a.evaluate(() => window.probe);
        endBytes = bytes(release.sent);
        syncBytes = release.sync ?? 0;
        // Wait for the deferred display pass on very large roles before undo.
        await b.waitForFunction(id => window.scene.decorationsById.get(id)?.x !== 0, id);
        commitMs = performance.now() - releaseStart;
        await a.keyboard.press('Control+z');
        await b.waitForFunction(id => window.scene.decoDisplays.get(id)?.container.x === 0 && window.scene.decorationsById.get(id)?.x === 0, id);
        await wait(100);
      }
      if (!trial) continue;
      if (errors.length) throw Error('Browser errors: ' + errors.join('; '));
      const positions = new Set(peer.positions.filter(Number.isFinite)).size;
      if (drag && !slow && positions < 5)
        throw Error(`${version} ${n} ${mode} trial ${trial}: ${positions} distinct preview paints in ${dt.toFixed(2)} s, ${sent.length} packets`);
      if (mode !== 'idle' && !sent.length) throw Error('Missing traffic ' + mode);
      rows.push({
        n,
        users,
        slow,
        mode,
        trial,
        dt,
        commitMs,
        cursors: peer.cursors,
        positions,
        startBytes,
        endBytes,
        syncBytes,
        packets: sent.length,
        sentKBs: bytes(sent) / dt / 1000,
        receivedKBs: bytes(received) / dt / 1000,
        peak: Math.max(0, ...sent.map(p => p[0])),
        task: (100 * (end.TaskDuration - t0.TaskDuration)) / dt,
        script: (100 * (end.ScriptDuration - t0.ScriptDuration)) / dt,
        fps: frames.length / dt,
        frameP95: percentile(frames),
        longTasks: long.length,
        latencyP95: percentile(latencies),
        shell,
        list,
        glows,
        lookups,
        indices,
        renders,
        latencies,
        frames,
        long
      });
    }
    console.log(version, n, users, slow, mode, rows.at(-1).peak, rows.at(-1).task.toFixed(1));
  }
  memory.push(await heap());
  if (n === 600 && !slow && users === 2) {
    await b
      .locator('.pixi-host canvas')
      .first()
      .screenshot({ path: folder + '/' + version + '.png' });
    for (let i = 0; i < 3; i++) {
      const guest = await ctx.newPage();
      await join(guest);
      await guest.close();
      await wait(300);
      memory.push(await heap());
    }
  }
  await ctx.close();
  return { n, users, slow, memory };
}

const server = await startCollabTestServer(DEFAULT_COLLAB_BENCH_API_PORT);
const browser = await chromium.launch(resolveChromeLaunchOptions());
const watchdog = setTimeout(() => {
  console.error('Benchmark exceeded ten minutes');
  void browser.close();
}, 600_000);
try {
  const versions = process.argv.includes('--before') ? ['before'] : process.argv.includes('--after') ? ['after'] : ['before', 'after'];
  for (const version of versions) {
    const vite = await compile(version);
    try {
      const file = folder + '/' + (staticCacheDisabled ? 'without-static-cache' : version) + '.json';
      const data =
        process.argv.includes('--resume') && existsSync(file)
          ? JSON.parse(readFileSync(file, 'utf8'))
          : {
              base,
              version,
              chrome: browser.version(),
              staticCacheDisabled,
              receiverForeground: process.argv.includes('--receive-foreground'),
              rows: [],
              heaps: []
            };
      const cases = staticCacheDisabled
        ? [[3000, 2, false]]
        : process.argv.includes('--core')
          ? [
              [600, 2, false],
              [3000, 2, false]
            ]
          : [
              [1, 2, false],
              [100, 2, false],
              [600, 2, false],
              [1000, 2, false],
              [3000, 2, false],
              [600, 4, false],
              [600, 2, true]
            ];
      for (const [n, users, slow] of cases) {
        if (data.base !== base || data.chrome !== browser.version()) throw Error('Incompatible benchmark checkpoint');
        if (data.heaps.some(r => r.n === n && r.users === users && r.slow === slow)) continue;
        console.log('Running', version, n, users, slow);
        data.heaps.push(await scenario(browser, version, n, users, slow, data.rows));
        const order = row => cases.findIndex(([count, peers, congested]) => row.n === count && row.users === peers && row.slow === congested);
        data.heaps.sort((a, b) => order(a) - order(b));
        data.rows.sort((a, b) => order(a) - order(b));
        writeFileSync(file, JSON.stringify(data));
      }
    } finally {
      await vite.close();
    }
  }
} finally {
  clearTimeout(watchdog);
  await browser.close();
  await server.close();
}

if (existsSync(folder + '/before.json') && existsSync(folder + '/after.json')) await import('./reportCollab.mjs');
