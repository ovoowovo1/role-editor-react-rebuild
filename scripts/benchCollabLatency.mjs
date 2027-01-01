import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { build } from 'vite';
import { startCollabTestServer } from '../e2e/collabTestServer.ts';
import { percentile } from './lib/benchStats.ts';
import {
  DEFAULT_COLLAB_BENCH_API_PORT,
  DEFAULT_COLLAB_BENCH_PREVIEW_PORT,
  importRoleAndCreateRoom,
  makeBenchCollabRole,
  resolveChromeLaunchOptions,
  startCollabPreview,
  waitMs
} from './lib/collabBenchHarness.mjs';

const outDir = 'node_modules/.cache/collab-latency';
const senderScheduler = process.argv.includes('--sender-scheduler');
const reportDir = process.env.COLLAB_BENCH_OUTPUT ?? (senderScheduler ? 'reports/collab-sender' : 'reports/collab-latency');
const origin = `http://127.0.0.1:${DEFAULT_COLLAB_BENCH_PREVIEW_PORT}`;
const layers = 3000;
const id = 'latency-0';
const regularInterval = 80;
const steps = 16;
const launchOptions = resolveChromeLaunchOptions();
const wait = waitMs;

function instrumentation() {
  const now = () => performance.timeOrigin + performance.now();
  const seen = new Set();
  const arrivals = new Map();
  const frames = new Map();
  const receivedMotions = new Map();
  const sentMotions = new Map();
  function motionHeader(data, history) {
    const decoded = window.__latency.decodeMotion?.(data.subarray(1), history, true);
    if (!decoded) return null;
    history.set(decoded.client, decoded);
    return {
      key: `${decoded.client}:${decoded.sequence}`,
      hasDrag: Boolean(decoded.dragPreview),
      dx: decoded.dragPreview?.dx
    };
  }
  let currentMotion;
  let lastInput;
  let release;
  let syncReceived;
  let roleApplied;
  let finalFrame;
  const samples = { inputs: [], motionPackets: [], sent: [], positions: [], caches: [], releases: [], updates: [] };
  const probe = {
    cacheEnabled: false,
    pressure: false,
    reset() {
      seen.clear();
      arrivals.clear();
      frames.clear();
      currentMotion = lastInput = release = syncReceived = roleApplied = finalFrame = undefined;
      for (const array of Object.values(samples)) array.length = 0;
    },
    samples,
    frame(dx) {
      if (lastInput) frames.set(dx, { input: lastInput, at: now() });
    },
    accept(client, seq, drag) {
      if (!drag) return;
      const key = client + ':' + seq;
      currentMotion = { key, arrived: arrivals.get(key), accepted: now(), x: drag.dx };
    },
    apply() {
      if (syncReceived !== undefined) roleApplied = now();
    },
    committed() {
      return finalFrame;
    },
    paint(start) {
      const scene = window.__latency.scene;
      const point = scene?.remoteDragPositions?.get('latency-0');
      const display = scene?.decoDisplays.get('latency-0')?.container;
      if (!display) return;
      const painted = now();
      if (point && currentMotion && Math.abs(point.x - currentMotion.x) < 0.001 && !seen.has(currentMotion.key)) {
        seen.add(currentMotion.key);
        samples.positions.push({ ...currentMotion, painted, renderMs: painted - start });
      }
      if (!point && roleApplied !== undefined && !finalFrame) {
        const canonical = scene.decorationsById.get('latency-0')?.x;
        if (display.x === canonical && canonical !== 0) {
          finalFrame = { painted, x: canonical, syncReceived, roleApplied, renderMs: painted - start };
        }
      }
    },
    cache(kind, start, created) {
      if (created) samples[kind].push(now() - start);
    },
    now,
    release() {
      return release;
    }
  };
  window.__latency = probe;

  document.addEventListener(
    'pointermove',
    event => {
      if (event.buttons !== 1 || !event.target.matches?.('.pixi-host canvas')) return;
      lastInput = { at: performance.timeOrigin + event.timeStamp, x: event.clientX };
      samples.inputs.push(lastInput);
    },
    true
  );
  document.addEventListener(
    'pointerup',
    event => {
      if (event.target.matches?.('.pixi-host canvas')) release = performance.timeOrigin + event.timeStamp;
    },
    true
  );

  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', event => {
        const data = new Uint8Array(event.data);
        if (data[0] === 0 && data[1] === 2) syncReceived = now();
        if (data[0] === 3) {
          const header = motionHeader(data, receivedMotions);
          if (header) arrivals.set(header.key, now());
        }
      });
    }
    get bufferedAmount() {
      return probe.pressure ? 96_000 : super.bufferedAmount;
    }
    send(data) {
      if (data[0] === 0 && data[1] === 2) samples.updates.push(now());
      if (data[0] === 3 || data[0] === 5) {
        const sent = now();
        samples.motionPackets.push(sent);
        const header = motionHeader(data, sentMotions);
        const frame = header ? frames.get(header.dx) : undefined;
        if (header?.hasDrag && frame) samples.sent.push({ key: header.key, input: frame.input, frameAt: frame.at, sent });
      }
      super.send(data);
    }
  };
}

const hooks = new Map([
  ['stageInteractions.ts', []],
  [
    'dragInteractions.ts',
    [['    if (cursor === undefined) publish(preview);', '    window.__latency.frame(preview.dx); if (cursor === undefined) publish(preview);']]
  ],
  [
    'remoteDrag.ts',
    [
      [
        'scene.dragBatch = beginDragBatch(scene, preview);',
        'const cacheStart = window.__latency.now(); scene.dragBatch = beginDragBatch(scene, preview) ?? (window.__latency.cacheEnabled ? beginStaticDragCache(scene, preview) : undefined); window.__latency.cache("caches", cacheStart, !!scene.dragBatch);'
      ]
    ]
  ],
  [
    'dragBatch.ts',
    [
      [
        'scene.dragBatch?.release();',
        'const releaseStart = window.__latency.now(); scene.dragBatch?.release(); window.__latency.cache("releases", releaseStart, !!scene.dragBatch);'
      ]
    ]
  ],
  [
    'collabPresenceController.ts',
    [
      [
        "import { decodeMotion, encodeMotion, type Motion } from './livePresence';",
        "import { decodeMotion, encodeMotion, type Motion } from './livePresence';\nif (typeof window !== 'undefined' && window.__latency) window.__latency.decodeMotion = decodeMotion;"
      ],
      ['this.motions.set(motion.client,', 'window.__latency.accept(motion.client, motion.sequence, nextPreview); this.motions.set(motion.client,']
    ]
  ],
  [
    'collabSession.ts',
    [
      [
        'this.callbacks.onRemoteRoleChange(this.readRole(), replaced);',
        'this.callbacks.onRemoteRoleChange(this.readRole(), replaced); window.__latency.apply();'
      ]
    ]
  ],
  ['stageSceneLifecycle.ts', [['sceneRef.current = scene;', 'sceneRef.current = scene; window.__latency.scene = scene;']]],
  ['stageApplicationLifecycle.ts', [['app.render();', 'const renderStart = window.__latency.now(); app.render(); window.__latency.paint(renderStart);']]]
]);

function probePlugin() {
  return {
    name: 'collab-latency-benchmark',
    enforce: 'pre',
    transform(code, path) {
      const file = path.split(/[\\/]/).at(-1);
      const targets = hooks.get(file);
      code = code.replaceAll('\r\n', '\n');
      if (!targets || !path.replaceAll('\\', '/').includes('/src/')) return;
      if (file === 'stageInteractions.ts') {
        const decision = 'return combineDragPresence &&';
        if (!code.includes(decision)) throw new Error('Missing combined presence decision');
        return code.replace(decision, 'return Boolean(window.__latency.combinedPresence) &&');
      }
      if (file === 'remoteDrag.ts') code = "import { beginStaticDragCache } from './dragBatch';\n" + code;
      for (const [anchor, replacement] of targets) {
        if (!code.includes(anchor)) throw new Error('Missing benchmark anchor in ' + file);
        code = code.replace(anchor, replacement);
      }
      return code;
    }
  };
}

async function setup(senderBrowser, viewerBrowser) {
  const makePage = async browser => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(instrumentation);
    await context.route('**/*', route => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
    return context.newPage();
  };
  const sender = await makePage(senderBrowser);
  const viewer = await makePage(viewerBrowser);
  const errors = [];
  for (const page of [sender, viewer]) {
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(error.message));
  }

  const role = makeBenchCollabRole(layers, i => `latency-${i}`);
  const { url, badge } = await importRoleAndCreateRoom(sender, origin, role, 'latency.json', id);
  await viewer.goto(url);
  await viewer.getByTestId('layer-row-' + id).waitFor();
  await badge.click();
  await viewer.getByTestId('layer-peer-badge-' + id).waitFor();

  const input = await sender.context().newCDPSession(sender);
  const box = await sender.locator('.pixi-host canvas').first().boundingBox();
  if (!box) throw new Error('Sender canvas is missing');
  const x = Math.round(box.x + box.width / 2),
    y = Math.round(box.y + box.height / 2);
  return { sender, viewer, input, x, y, errors };
}

async function runTrial({ sender, viewer, input, x, y, errors }, enabled, trial, interval = regularInterval) {
  const cacheEnabled = !senderScheduler && enabled;
  const mouse = (type, offset, buttons) =>
    input.send('Input.dispatchMouseEvent', {
      type,
      x: x + offset,
      y,
      buttons,
      pointerType: 'mouse',
      ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
    });
  await viewer.evaluate(cache => {
    window.__latency.reset();
    window.__latency.cacheEnabled = cache;
  }, cacheEnabled);
  await sender.evaluate(combinedPresence => {
    window.__latency.reset();
    window.__latency.combinedPresence = combinedPresence;
  }, senderScheduler && enabled);
  await mouse('mouseMoved', 0, 0);
  await mouse('mousePressed', 0, 1);
  // Use the same native input sequence and monotonic deadlines for both modes.
  const start = performance.now() + interval;
  const scheduled = [];
  for (let i = 1; i <= steps; i++) {
    const due = start + (i - 1) * interval;
    await wait(due - performance.now());
    scheduled.push(performance.now() - start);
    await mouse('mouseMoved', i * 2, 1);
  }
  await wait(start + steps * interval - performance.now());
  await mouse('mouseReleased', steps * 2, 0);
  const committed = await viewer.waitForFunction(() => window.__latency.committed()).then(handle => handle.jsonValue());
  const [source, target] = await Promise.all([
    sender.evaluate(() => ({ ...window.__latency.samples, release: window.__latency.release() })),
    viewer.evaluate(() => window.__latency.samples)
  ]);
  const senderX = await sender.evaluate(id => window.__latency.scene.decorationsById.get(id)?.x, id);
  const packets = new Map(source.sent.map(packet => [packet.key, packet]));
  const timings = target.positions.flatMap(position => {
    const packet = packets.get(position.key);
    // The fixture has unit scale and starts at x=0. Match the exact event
    // coordinate as well as client/sequence to reject stale input samples.
    if (!packet || !Number.isFinite(position.arrived) || packet.sent >= source.release || Math.abs(packet.input.x - x - position.x) > 0.25) return [];
    return [
      {
        inputToSend: packet.sent - packet.input.at,
        inputToFrame: packet.frameAt - packet.input.at,
        frameToSend: packet.sent - packet.frameAt,
        sendToArrival: position.arrived - packet.sent,
        arrivalToAccept: position.accepted - position.arrived,
        acceptToPaint: position.painted - position.accepted,
        inputToPaint: position.painted - packet.input.at,
        renderMs: position.renderMs
      }
    ];
  });
  const intervals = source.inputs.slice(1).map((sample, index) => sample.at - source.inputs[index].at);
  const motionPackets = source.motionPackets.filter(at => at >= source.inputs[0]?.at && at < source.release).length;
  if (senderScheduler && enabled && interval >= 33 && motionPackets > source.inputs.length) throw new Error('Combined updates sent extra frames');
  if (errors.length) throw new Error(errors.join('\n'));
  if (
    timings.length < (interval < 33 ? 3 : 12) ||
    source.inputs.length !== steps ||
    !source.release ||
    !source.updates.length ||
    committed.x !== senderX ||
    target.caches.length > 0 !== cacheEnabled
  ) {
    throw new Error(
      JSON.stringify({
        trial,
        cacheEnabled,
        matches: timings.length,
        inputs: source.inputs.length,
        paints: target.positions.length,
        committed,
        senderX,
        caches: target.caches,
        release: source.release
      })
    );
  }
  await sender.keyboard.press('Control+z');
  for (const page of [sender, viewer]) {
    await page.waitForFunction(id => {
      const scene = window.__latency.scene;
      return scene.decorationsById.get(id)?.x === 0 && scene.decoDisplays.get(id)?.container.x === 0;
    }, id);
  }
  await wait(150);

  return {
    trial,
    enabled,
    cacheEnabled,
    interval,
    scheduled,
    intervals,
    timings,
    motionPackets,
    previewP95: percentile(
      timings.map(t => t.inputToPaint),
      0.95
    ),
    release: {
      total: committed.painted - source.release,
      inputToSend: source.updates[0] - source.release,
      sendToReceive: committed.syncReceived - source.updates[0],
      receiveToRole: committed.roleApplied - committed.syncReceived,
      roleToPaint: committed.painted - committed.roleApplied
    },
    cacheCreate: target.caches,
    cacheRelease: target.releases
  };
}

mkdirSync(reportDir, { recursive: true });
const server = await startCollabTestServer(DEFAULT_COLLAB_BENCH_API_PORT);
let vite, senderBrowser, viewerBrowser;
try {
  await build({ logLevel: 'error', build: { outDir }, plugins: [probePlugin()] });
  vite = await startCollabPreview(outDir, { logLevel: 'error' });
  senderBrowser = await chromium.launch(launchOptions);
  viewerBrowser = await chromium.launch(launchOptions);
  const pages = await setup(senderBrowser, viewerBrowser);
  const scenarios = [];
  for (const interval of senderScheduler ? [regularInterval, 16] : [regularInterval]) {
    await runTrial(pages, false, 'warm-up-off', interval);
    await runTrial(pages, true, 'warm-up-on', interval);
    const rows = [];
    const pairedOrder = senderScheduler ? Array.from({ length: 4 }, () => [false, true, true, false]).flat() : [false, true, true, false, false, true];
    for (const [i, enabled] of pairedOrder.entries()) {
      const row = await runTrial(pages, enabled, i + 1, interval);
      rows.push(row);
      console.log(
        interval,
        enabled ? 'candidate' : 'baseline',
        row.previewP95.toFixed(2),
        row.release.total.toFixed(2),
        'matched',
        row.timings.length,
        'packets',
        row.motionPackets,
        'input median',
        percentile(row.intervals, 0.5).toFixed(2)
      );
    }
    const summary = Object.fromEntries(
      [false, true].map(enabled => {
        const trials = rows.filter(row => row.enabled === enabled);
        const durations = trials.map(row => row.intervals.reduce((total, intervalMs) => total + intervalMs, 0));
        const timings = trials.flatMap(row => row.timings);
        const p95 = key =>
          percentile(
            timings.map(t => t[key]),
            0.95
          );
        return [
          enabled ? 'on' : 'off',
          {
            matched: timings.length,
            packetsMedian: percentile(
              trials.map(row => row.motionPackets),
              0.5
            ),
            inputMedian: percentile(
              trials.flatMap(row => row.intervals),
              0.5
            ),
            durationMedian: percentile(durations, 0.5),
            previewP95: p95('inputToPaint'),
            inputToSendP95: p95('inputToSend'),
            inputToFrameP95: p95('inputToFrame'),
            frameToSendP95: p95('frameToSend'),
            sendToArrivalP95: p95('sendToArrival'),
            arrivalToAcceptP95: p95('arrivalToAccept'),
            acceptToPaintP95: p95('acceptToPaint'),
            releaseMedian: percentile(
              trials.map(row => row.release.total),
              0.5
            ),
            cacheCreateMedian: percentile(
              trials.flatMap(row => row.cacheCreate),
              0.5
            ),
            cacheReleaseMedian: percentile(
              trials.flatMap(row => row.cacheRelease),
              0.5
            )
          }
        ];
      })
    );
    const comparable =
      Math.abs(summary.on.durationMedian - summary.off.durationMedian) <= interval && Math.abs(summary.on.inputMedian - summary.off.inputMedian) <= 10;
    const passed = comparable && summary.on.previewP95 < summary.off.previewP95 && summary.on.releaseMedian <= summary.off.releaseMedian;
    scenarios.push({ interval, comparable, passed, summary, rows });
    console.log({ interval, comparable, passed, summary });
  }
  const decision = senderScheduler
    ? scenarios[0].summary.off.previewP95 - scenarios[0].summary.on.previewP95 >= 5 &&
      scenarios.every(
        ({ comparable, summary }) =>
          comparable &&
          summary.on.packetsMedian <= summary.off.packetsMedian &&
          summary.on.releaseMedian <= summary.off.releaseMedian &&
          summary.on.previewP95 <= summary.off.previewP95
      )
      ? 'on'
      : 'off'
    : scenarios[0].passed
      ? 'on'
      : 'off';
  const result = senderScheduler ? { scenarios } : scenarios[0];
  writeFileSync(
    reportDir + '/results.json',
    JSON.stringify(
      {
        chrome: senderBrowser.version(),
        layers,
        steps,
        decision,
        ...result
      },
      null,
      2
    ) + '\n'
  );
  console.log({ decision });
} finally {
  await Promise.all([senderBrowser?.close(), viewerBrowser?.close()]);
  try {
    await vite?.close();
  } finally {
    await server.close();
  }
}
