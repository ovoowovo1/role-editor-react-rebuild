import fs from 'node:fs';
import { chromium } from 'playwright';
const dir = 'reports/black-fill-visuals/V5-data/',
  stage = process.argv[2] || 'a';
const dist = dir + 'node_modules/onnxruntime-web/dist/';
const groups = JSON.parse(fs.readFileSync(dir + stage + '-compare.json'));
const allowed = new Set(groups.map(([name]) => name));
const browser = await chromium.launch({
  headless: true,
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
try {
  const page = await browser.newPage();
  page.on('pageerror', console.error);
  await page.route('**/*', async route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!file)
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><script src="/ort.wasm.min.js"></script>'
      });
    if (file === 'model') return route.fulfill({ path: dir + stage + '-rank.onnx' });
    if (allowed.has(file)) return route.fulfill({ body: fs.readFileSync(dir + file), contentType: 'application/octet-stream' });
    if (/^ort[.\w-]+\.(m?js|wasm)$/.test(file))
      return route.fulfill({
        path: dist + file,
        contentType: file.endsWith('wasm') ? 'application/wasm' : 'application/javascript'
      });
    return route.abort();
  });
  await page.goto('http://localhost/');
  const result = await page.evaluate(async groups => {
    ort.env.wasm.numThreads = 1;
    const t = performance.now(),
      session = await ort.InferenceSession.create('/model', { executionProviders: ['wasm'] });
    const loadMs = performance.now() - t;
    let maxError = 0,
      mismatch = 0;
    const argmax = a => a.indexOf(Math.max(...a));
    const rows = [];
    for (const [name, expected] of groups) {
      const response = await fetch('/' + name),
        raw = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      const image = Float32Array.from(new Uint8Array(raw, 0, 655360), x => x / 255),
        features = new Float32Array(480);
      const f = new Float32Array(raw, 655360);
      const geo = [];
      for (let i = 0; i < 32; i++) {
        features.set(f.subarray(i * 18, i * 18 + 15), i * 15);
        geo.push(f[i * 18] - 4 * (f[i * 18 + 1] + f[i * 18 + 2]));
      }
      const start = performance.now();
      const { score } = await session.run({
        image: new ort.Tensor('float32', image, [1, 40, 128, 128]),
        features: new ort.Tensor('float32', features, [1, 32, 15])
      });
      const ms = performance.now() - start;
      const y = score.data;
      for (let i = 0; i < 32; i++) maxError = Math.max(maxError, Math.abs(y[i] - expected[i]));
      if (argmax(y) !== argmax(expected)) mismatch++;
      const gain = i => 100 * Math.max(0, f[18 * i + 16]);
      rows.push([ms, gain(argmax(geo)), gain(argmax(y))]);
    }
    const avg = fn => rows.reduce((a, v) => a + fn(v), 0) / rows.length;
    return {
      loadMs,
      maxError,
      mismatch,
      n: rows.length,
      firstMs: rows[0][0],
      meanMs: avg(r => r[0]),
      geoPP: avg(r => r[1]),
      cnnPP: avg(r => r[2]),
      budget1msPP: avg(r => (r[0] <= 1 ? r[2] : 0))
    };
  }, groups);
  fs.writeFileSync(dir + stage + '-browser.json', JSON.stringify(result, null, 2));
  console.log(result);
} finally {
  await browser.close();
}
