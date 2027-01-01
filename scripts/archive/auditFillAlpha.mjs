// node --import tsx scripts/auditFillAlpha.mjs
import fs from 'node:fs';
import { chromium } from 'playwright';
import { place, composite } from '../src/lib/conversion/black-fill-v2/compositor.ts';
import { visibleFlags, isExposed } from '../src/lib/conversion/black-fill-v2/qualityValidator.ts';
import { rasterizeOptionToRgba } from '../src/lib/conversion/decorationRaster.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { decodePngFile } from '../src/test/blackFillAudit.ts';
import sharp from 'sharp';
const out = 'reports/v51/';
fs.mkdirSync(out, { recursive: true });
const size = 256,
  n = 32;
const source = [];
for (let y = 0; y < n; y++)
  for (let x = 0; x < n; x++) {
    const edge = Math.hypot(x - 16, y - 16);
    source.push(
      ...(edge > 14
        ? [0, 0, 0, 0]
        : x === 9 && y > 9 && y < 22
          ? [255, 0, 0, 48]
          : x === 14 && y > 9 && y < 21
            ? [48, 0, 0, 255]
            : x === 20 && y > 7 && y < 26
              ? [0, 0, 0, 204]
              : edge > 12
                ? [0, 0, 0, 145]
                : [0, 0, 0, 255])
    );
  }
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 500 }, deviceScaleFactor: 1.5 });
  await page.addScriptTag({ path: 'node_modules/pixi.js/dist/pixi.min.js' });
  const render = async (source, n) =>
    page.evaluate(
      ({ source, n, size }) => {
        const app = new PIXI.Application({
          width: size,
          height: size,
          backgroundColor: 0xff0000,
          preserveDrawingBuffer: true,
          antialias: false
        });
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = n;
        canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(source), n, n), 0, 0);
        const s = PIXI.Sprite.from(canvas);
        s.anchor.set(0.5);
        s.position.set(size / 2, size / 2);
        s.scale.set(7, 6);
        s.angle = 23;
        app.stage.addChild(s);
        app.renderer.render(app.stage);
        const copy = document.createElement('canvas');
        copy.width = copy.height = size;
        const ctx = copy.getContext('2d');
        ctx.drawImage(app.view, 0, 0);
        const data = Array.from(ctx.getImageData(0, 0, size, size).data);
        app.destroy(true);
        return data;
      },
      { source, n, size }
    );
  const pixels = await render(source, n);
  const m = { width: n, height: n, originX: -16, originY: -16, core: { x: 0, y: 0 }, rgba: Uint8Array.from(source) };
  const pose = place(m, { x: 128, y: 128 }, 7, 6, (23 * Math.PI) / 180);
  const zone = new Uint8Array(size * size).fill(1);
  const fg = composite([pose], { x: 0, y: 0, width: size, height: size, step: 1, zone, total: zone.length });
  const bg = Float32Array.of(255, 0, 0, 255);
  const prediction = Buffer.alloc(pixels.length),
    diag = Buffer.alloc(pixels.length),
    old = Buffer.alloc(pixels.length);
  let max = 0,
    sum = 0,
    count = 0,
    exposed = 0,
    intrinsic = 0;
  for (let i = 0; i < fg.length; i += 4) {
    const [r, g, b, a] = fg.subarray(i, i + 4);
    const color = [Math.round((r * a) / 255 + 255 - a), Math.round((g * a) / 255), Math.round((b * a) / 255), 255];
    prediction.set(color, i);
    const flags = visibleFlags(r, g, b, a, 16, bg);
    const inside = a >= 128;
    if (inside) {
      for (let j = 0; j < 3; j++) {
        const diff = Math.abs(color[j] - pixels[i + j]);
        sum += diff;
        max = Math.max(max, diff);
        count++;
      }
      if (isExposed(flags)) exposed++;
      else if (flags) intrinsic++;
    }
    diag.writeUInt32BE(!inside ? 0xe9f0f6ff : isExposed(flags) ? 0xffda24ff : flags ? 0xd946efff : 0x0b1120ff, i);
    old.writeUInt32BE(!inside ? 0xe9f0f6ff : a >= 100 && r > 32 ? 0xd946efff : a < 245 ? 0xef4444ff : 0x0b1120ff, i);
  }
  const png = async data =>
    (
      await sharp(Buffer.from(data), { raw: { width: size, height: size, channels: 4 } })
        .png()
        .toBuffer()
    ).toString('base64');
  const blocks = await Promise.all(
    [pixels, prediction, old, diag].map(
      async (p, i) =>
        '<div><img src="data:image/png;base64,' +
        (await png(p)) +
        '"><p>' +
        ['Chrome / Pixi 實際渲染', 'V5.1 合成', '舊分類規則', '新分類規則'][i] +
        '</p></div>'
    )
  );
  const stats = { samples: count / 3, max, mean: sum / count, exposed, intrinsic };
  fs.writeFileSync(out + 'pixi.json', JSON.stringify(stats));
  console.log(stats);
  await page.setContent(
    '<meta charset="utf-8"><style>body{font:17px Microsoft JhengHei,sans-serif;color:#173449;background:#e9f0f6;margin:25px}main{display:flex;gap:10px}div{text-align:center;background:white;border-radius:10px}img{width:229px}</style><h2>透明度驗證　｜　紅底、旋轉 23°、黑色門檻 16</h2><main>' +
      blocks.join('') +
      '</main><p>黃色為紅底透出，紫色為素材自身雜色，紅色為一般缺口。診斷圖只顯示 Alpha ≥ 128 的範圍。</p><p>合成測試圖　·　每色頻平均絕對誤差 ' +
      stats.mean.toFixed(3) +
      ' / 255　·　最大誤差 ' +
      max +
      ' / 255</p>'
  );
  await page.screenshot({ path: out + 'alpha.png', fullPage: true });
  // Use the same raster in both renderers to isolate texture filtering.
  const part = filterPartOptionsByCamp('deco', 'skydow').find(p => p.code === 'skydow_deco_304');
  const sprite = rasterizeOptionToRgba(part, decodePngFile('public/assets/gaf/decorations.png'));
  const dim = Math.max(sprite.width, sprite.height) + 4;
  const data = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < sprite.height; y++) {
    const offset = 4 * ((Math.floor((dim - sprite.height) / 2) + y) * dim + Math.floor((dim - sprite.width) / 2));
    data.set(sprite.rgba.subarray(y * sprite.width * 4, (y + 1) * sprite.width * 4), offset);
  }
  const actual = await render([...data], dim);
  const layer = place({ ...m, width: dim, height: dim, originX: -dim / 2, originY: -dim / 2, rgba: data }, { x: 128, y: 128 }, 7, 6, (23 * Math.PI) / 180);
  const model = composite([layer], { x: 0, y: 0, width: size, height: size, step: 1, zone, total: zone.length });
  let total = 0,
    peak = 0,
    channels = 0;
  for (let k = 0; k < model.length; k += 4) {
    const a = model[k + 3];
    if (!a && actual[k] === 255 && actual[k + 1] === 0 && actual[k + 2] === 0) continue;
    for (let c = 0; c < 3; c++) {
      const delta = Math.abs(Math.round((model[k + c] * a) / 255 + (c === 0 ? 255 - a : 0)) - actual[k + c]);
      peak = Math.max(peak, delta);
      total += delta;
      channels++;
    }
  }
  const measured = { code: part.code, samples: channels / 3, max: peak, mean: total / channels };
  console.log(measured);
  fs.writeFileSync(out + 'sprite.json', JSON.stringify(measured));
} finally {
  await browser.close();
}
