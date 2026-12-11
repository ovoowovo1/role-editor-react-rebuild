import { build, preview } from 'vite';
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { relative } from 'node:path';
import { startCollabTestServer } from '../e2e/collabTestServer.ts';
import { makeEditorSmokeRole } from '../e2e/editorSmoke.helpers.ts';

const base = 'a8fc605';
const folder = 'reports/collab';
mkdirSync(folder, { recursive: true });
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20 });
const changed = new Set(git('diff', '--name-only', base, '--', 'src').trim().split(/\r?\n/));
const chrome = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';

// Instrument only the two isolated production builds, never dist or the dev server.
async function compile(version) {
  const outDir = 'node_modules/.cache/collab-' + version;
  const hooks = [
    ['EditorShell.tsx', 'function EditorShell() {', 'shell'],
    ['LayerListFixed.tsx', '}: LayerListProps, ref) {', 'list'],
    ['peerSelectionGlow.ts', '  const depth = new Map(selected.map(id => [id, 1]));', 'glows'],
    ['remoteDrag.ts', 'new Map(role.decorations.map(layer => [layer.id, layer]));', 'lookups'],
    ['decorationHitIndex.ts', 'const orderById = new Map<string, number>();', 'indices'],
    ['stageApplicationLifecycle.ts', 'app.render();', 'renders']
  ];
  const seen = new Set();
  await build({ logLevel: 'error', build: { outDir }, plugins: [{
    name: 'collab-bench', enforce: 'pre',
    transform(code, id) {
      const path = relative(process.cwd(), id).replaceAll('\\', '/');
      if (!path.startsWith('src/') || !/\.tsx?$/.test(path)) return;
      if (version === 'before' && changed.has(path)) code = git('show', base + ':' + path);
      for (const [file, anchor, name] of hooks) {
        if (!path.endsWith('/' + file) || !code.includes(anchor)) continue;
        seen.add(name);
        code = code.replace(anchor, anchor + ' window.probe.' + name + '++;'
          + (name === 'renders' ? ' window.painted();' : ''));
      }
      return code.replace('sceneRef.current = scene;', 'sceneRef.current = window.scene = scene;');
    }
  }] });
  if (seen.size !== hooks.length) throw Error('Missing probes: ' + hooks.filter(h => !seen.has(h[2])));
  return preview({ configFile: false, build: { outDir }, preview: {
    host: '127.0.0.1', port: 18925, strictPort: true,
    proxy: { '/api/collab': { target: 'http://127.0.0.1:18924', ws: true } }
  } });
}

function probes() {
  const now = () => performance.timeOrigin + performance.now();
  let pending = false;
  window.reset = () => {
    pending = false;
    window.probe = { shell: 0, list: 0, glows: 0, lookups: 0, indices: 0, renders: 0,
      sent: [], received: [], paints: [], frames: [], long: [] };
  };
  window.reset();
  window.painted = () => {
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
        if (type === 1 || type === 3) {
          window.probe.received.push([e.data.byteLength, now()]);
          pending = true;
        }
      });
    }
    get bufferedAmount() { return window.queue ?? super.bufferedAmount; }
    send(data) {
      if (data[0] === 1 || data[0] === 3) window.probe.sent.push([data.byteLength, now()]);
      if (data[0] === 0) window.probe.sync = (window.probe.sync ?? 0) + data.byteLength;
      super.send(data);
    }
  };
}

function percentile(values, q = .95) {
  return values.length ? values.slice().sort((a,b) => a-b)[Math.ceil(values.length*q)-1] : null;
}
const bytes = packets => packets.reduce((sum, [size]) => sum + size, 0);
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
const reset = p => p.evaluate(() => window.reset());

async function scenario(browser, version, n, users, slow, rows) {
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(20000);
  await ctx.addInitScript(probes);
  const origin = 'http://127.0.0.1:18925/';
  await ctx.route('**/*', r => r.request().url().startsWith(origin) ? r.continue() : r.abort());
  const a = await ctx.newPage(), b = await ctx.newPage();
  const role = makeEditorSmokeRole(1);
  role.decorations = Array.from({length:n}, (_,i) => ({ ...role.decorations[0],
    id: 'deco_00000000-0000-4000-8000-' + String(i).padStart(12,'0'),
    x: i ? (i%23-11)*4 : 0, y: i ? (i%17-8)*5 : 0, scaleX: i ? 0.3 : 1, scaleY: i ? 0.3 : 1 }));
  role.headLayerIndex = n;
  const id = role.decorations[0].id;
  await a.goto(origin);
  await a.getByTestId('import-file-input').setInputFiles({ name:'perf.json', mimeType:'application/json',
    buffer: Buffer.from(JSON.stringify(role)) });
  const badge = a.getByTestId('layer-row-' + id).locator('.layer-badge');
  await badge.waitFor();
  await a.getByTestId('collab-open-button').click();
  await a.getByTestId('collab-create-submit').click();
  const url = await a.getByTestId('collab-share-url-input').inputValue();
  await a.keyboard.press('Escape');
  const join = async p => {
    await p.goto(url);
    await p.getByTestId('layer-row-' + id).waitFor();
  };
  await join(b);
  for (let i=2; i<users; i++) await join(await ctx.newPage());
  const cdp = await ctx.newCDPSession(b);
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    return (await metrics()).JSHeapUsedSize;
  };
  const box = await a.locator('.pixi-host canvas').first().boundingBox();
  const x = box.x + box.width/2, y = box.y + box.height/2;
  await badge.click();
  await b.getByTestId('layer-peer-badge-' + id).waitFor();
  await a.mouse.move(x,y);
  await wait(400);
  const memory = [await heap()];
  for (const mode of ['single','idle','cursor','all']) {
    if (mode === 'idle' && n > 1) {
      await a.keyboard.press('Control+a');
      await wait(400);
    }
    const drag = mode === 'single' || mode === 'all';
    for (let trial=0; trial<=3; trial++) {
      await a.mouse.move(x,y);
      await wait(100);
      await reset(a);
      if (drag) {
        await a.mouse.down();
        await a.mouse.move(x+10,y+4);
        await b.waitForFunction(count => window.scene?.remoteDragPositions?.size === count, mode === 'single' ? 1 : n);
      }
      await wait(100);
      const startBytes = await a.evaluate(() => window.probe.sent.reduce((s,[v])=>s+v,0));
      await Promise.all([reset(a),reset(b)]);
      const t0 = await metrics();
      await a.evaluate(async ({x,y,mode,drag,slow,duration}) => {
        const canvas = document.querySelector('.pixi-host canvas');
        let i=0;
        const timer = setInterval(() => {
          i++;
          if (slow) window.queue = i%5 ? 96000 : 0;
          if (mode !== 'idle') canvas.dispatchEvent(new PointerEvent('pointermove', {
            bubbles:true, clientX:x+35*Math.sin(i/8),clientY:y+30*Math.cos(i/7),
            pointerId:1,pointerType:'mouse',isPrimary:true,buttons:drag?1:0
          }));
        },33);
        await new Promise(r=>setTimeout(r,duration));
        clearInterval(timer);
        window.queue = undefined;
      }, {x,y,mode,drag,slow,duration:trial?1000:300});
      const end = await metrics();
      const dt = end.Timestamp-t0.Timestamp;
      const [sent, peer] = await Promise.all([a.evaluate(()=>window.probe.sent), b.evaluate(()=>window.probe)]);
      const {received, paints, frames, long, shell, list, glows, lookups, indices, renders} = peer;
      const latencies = paints.flatMap(([i,t]) => sent[i]?.[0]===received[i][0] && t>=sent[i][1] ? [t-sent[i][1]] : []);
      let endBytes=0, syncBytes=0;
      if (drag) {
        await reset(a);
        await a.mouse.up();
        await b.waitForFunction(() => !window.scene.remoteDragPositions?.size);
        const release = await a.evaluate(()=>window.probe);
        endBytes = bytes(release.sent);
        syncBytes = release.sync ?? 0;
        // Wait for the deferred display pass on very large roles before undo.
        await b.waitForFunction(id => window.scene.decorationsById.get(id)?.x !== 0, id);
        await a.keyboard.press('Control+z');
        await b.waitForFunction(id => window.scene.decoDisplays.get(id)?.container.x === 0 &&
          window.scene.decorationsById.get(id)?.x === 0, id);
        await wait(100);
      }
      if (!trial) continue;
      if (mode !== 'idle' && !sent.length) throw Error('Missing traffic ' + mode);
      rows.push({ n, users, slow, mode, trial, dt, startBytes, endBytes, syncBytes, packets:sent.length,
        sentKBs:bytes(sent)/dt/1000, receivedKBs:bytes(received)/dt/1000, peak:Math.max(0,...sent.map(p=>p[0])),
        task:100*(end.TaskDuration-t0.TaskDuration)/dt, script:100*(end.ScriptDuration-t0.ScriptDuration)/dt,
        fps:frames.length/dt, frameP95:percentile(frames), longTasks:long.length, latencyP95:percentile(latencies),
        shell, list, glows, lookups, indices, renders, latencies, frames, long });
    }
    console.log(version,n,users,slow,mode,rows.at(-1).peak,rows.at(-1).task.toFixed(1));
  }
  memory.push(await heap());
  if (n === 600 && !slow && users === 2) {
    await b.locator('.pixi-host canvas').first().screenshot({path:folder+'/'+version+'.png'});
    for (let i=0;i<3;i++) {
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

const server = await startCollabTestServer(18924);
const browser = await chromium.launch({ executablePath: existsSync(chrome) ? chrome : undefined });
try {
  for (const version of ['before','after']) {
    const vite = await compile(version);
    try {
      const file = folder+'/'+version+'.json';
      const data = process.argv.includes('--resume') && existsSync(file)
        ? JSON.parse(readFileSync(file,'utf8')) : { base, version, chrome:browser.version(), rows:[], heaps:[] };
      const cases = [[1,2,false],[100,2,false],[600,2,false],[1000,2,false],[3000,2,false],[600,4,false],[600,2,true]];
      for (const [n, users, slow] of cases) {
        if (data.heaps.some(r => r.n === n && r.users === users && r.slow === slow)) continue;
        console.log('Running',version,n,users,slow);
        data.heaps.push(await scenario(browser, version, n, users, slow, data.rows));
        const order = row => cases.findIndex(([count, peers, congested]) =>
          row.n === count && row.users === peers && row.slow === congested);
        data.heaps.sort((a,b) => order(a)-order(b));
        data.rows.sort((a,b) => order(a)-order(b));
        writeFileSync(file, JSON.stringify(data));
      }
    } finally { await vite.close(); }
  }
} finally { await browser.close(); await server.close(); }

await import('./reportCollab.mjs');
