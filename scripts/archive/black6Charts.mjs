import fs from 'node:fs';
import { chromium } from 'playwright';
import sharp from 'sharp';
const root = 'reports/black-fill-visuals/',
  dir = root + 'V6-data/',
  dst = root + 'V6/';
fs.mkdirSync(dst, { recursive: true });
const read = name => JSON.parse(fs.readFileSync(dir + name + '.json', 'utf8'));
const rows = read('materials');
const pct = n => (100 * n).toFixed(2) + '%';
const cases = ['hat', 'egg', 'irregular'];
const chains = cases.map(id => new Map(read(id + '-closure').results.map(r => [r.code, r.shortest])));
const csv = [
  [
    'rank',
    'code',
    'V5shortlist',
    'blackPixels',
    'density',
    'edgeLength',
    'maxDepth',
    'curvatureRadians',
    'tips',
    'colorPixels',
    'coreX',
    'coreY',
    'scaleRatio',
    'chainTo10pct',
    'bestNext',
    'opaqueFraction',
    'score',
    ...cases.map(c => c + 'TestedChain')
  ],
  ...rows.map((r, i) => [
    i + 1,
    r.code,
    +r.inV5,
    r.black,
    r.density,
    r.line,
    r.thick,
    r.curve,
    r.corner,
    r.color,
    r.core?.x,
    r.core?.y,
    r.ratio,
    r.closure,
    r.partner?.next,
    r.partner?.paid,
    r.score,
    ...chains.map(c => c.get(r.code))
  ])
];
fs.writeFileSync(dst + 'materials.csv', '\uFEFF' + csv.map(a => a.join(',')).join('\r\n'));
const browser = await chromium.launch({
  headless: true,
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
const style = `<meta charset="utf-8"><style>
*{box-sizing:border-box}body{font:16px "Segoe UI","Microsoft JhengHei";color:#17334b;background:#eef3f6;padding:26px;margin:0;font-variant-numeric:tabular-nums}
h1{font-size:26px;margin:0 0 8px}p{margin:4px 0 16px;color:#39536a}
section{background:white;border-radius:12px;margin:12px 0;overflow:hidden}
.atlas{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.item{background:white;display:grid;grid-template-columns:106px 1fr;align-items:center;border-radius:10px;padding:12px 8px}
.item img{width:92px;height:80px;object-fit:contain;image-rendering:pixelated}
small{font-size:14px;color:#52677d}strong{color:#007d70}em{color:#c7451c;font-style:normal}
h2{font-size:18px;margin:0;background:#dce7ef;padding:10px 20px;display:flex;justify-content:space-between}
b{font-size:15px} .bar{display:flex;align-items:center;gap:9px;margin:0 0 7px}
.tile{display:inline-block;font-size:13px;font-weight:bold;padding:2px 7px;border-radius:5px;background:#dfe9f1}
.new{color:#006f60;background:#d8f3e8}
.grid{display:grid;grid-template-columns:repeat(3,1fr);text-align:center;padding:14px 12px}
.grid img{width:95%;height:237px;object-fit:contain;image-rendering:pixelated}
h3{font-size:16px; margin:6px 0} .grid div+div{border-left:1px solid #d9e4ec}
</style>`;
async function picture(name, html, w) {
  const page = await browser.newPage({ viewport: { width: w, height: 500 }, deviceScaleFactor: 1.5 });
  await page.setContent(style + html);
  await page.evaluate(() => document.fonts.ready);
  for (const scale of ['css', 'device']) await page.screenshot({ path: dst + name + (scale === 'css' ? '-preview' : '') + '.png', scale, fullPage: true });
  await page.close();
}
const title = '<h1>Skydow　素材黑邊與收尾能力</h1><p>深藍為純黑，橙色為其他可見像素。綠標代表未列入 V5 前 24 款。各素材按比例放大，數值為原圖像素。</p>';
const cards = rows.map(
  (r, i) => `<div class="item"><img src="data:image/png;base64,${r.thumbnail}"><div>
<div class="bar"><span class="tile ${r.inV5 ? '' : 'new'}">${i + 1}</span><b>${r.code.replace('skydow_', '')}</b></div>
${r.black ? `<strong>純黑 ${r.black} px</strong>　密度 ${pct(r.density)}<br><small>黑邊 ${r.line} px　內深 ${r.thick} px　尖角 ${r.corner}<br>收縮 ${r.ratio < 1 ? pct(r.ratio) : '未找到'}　評分 ${r.score.toFixed(3)}</small>` : '無符合閾值的純黑像素'}</div></div>`
);
try {
  await picture('materials', title + '<div class="atlas">' + cards.join('') + '</div>', 1140);
  await picture('top12', title + '<div class="atlas">' + cards.slice(0, 12).join('') + '</div>', 1140);
  const labels = { hat: '帽子', egg: '蛋形', irregular: '不規則輪廓' };
  let html = '<h1>Skydow　十萬個候選能到達哪些位置？</h1><p>橙紅代表沒有候選覆蓋，金色為可選素材位置較少的區域，深藍為選擇較多的區域。紫色為藏色區。</p>';
  for (const id of Object.keys(labels)) {
    const h = read(id + '-BC-heat'),
      bounds = read(id + '-BC-bounds').at(-1);
    const data = [];
    for (const type of ['support', 'black', 'gap']) {
      const pixels = Buffer.alloc(h.zone.length * 4);
      for (let i = 0; i < h.zone.length; i++) {
        const n = h[type === 'gap' ? 'black' : type][i];
        const color =
          h.zone[i] === 0
            ? 0xffffff
            : h.zone[i] === 2
              ? 0xa181c7
              : type === 'gap'
                ? h.support[i] === 0
                  ? 0xd44429
                  : !n
                    ? 0xf5ac38
                    : 0xc8d7df
                : !n
                  ? 0xd44429
                  : n < 4
                    ? 0xffb847
                    : n < 30
                      ? 0xf9df9a
                      : n < 300
                        ? 0x81cfc3
                        : n < 3000
                          ? 0x2b908b
                          : 0x163950;
        pixels.writeUInt32BE(color * 256 + 255, i * 4);
      }
      data.push(
        'data:image/png;base64,' +
          (
            await sharp(pixels, { raw: { width: h.width, height: h.height, channels: 4 } })
              .png()
              .toBuffer()
          ).toString('base64')
      );
    }
    html += `<section><h2>${labels[id]}<span>25 張鬆弛上界　可見支撐 ${pct(bounds.support.upper)}　直接純黑 ${pct(bounds.black.upper)}</span></h2><div class="grid">${data.map((u, i) => `<div><img src="${u}"><h3>${['有可見像素　' + pct(bounds.support.union), '可直接填黑　' + pct(bounds.black.union), '紅色無法觸及，黃色僅能部分遮蓋'][i]}</h3></div>`).join('')}</div></section>`;
  }
  await picture('heatmap', html + '<small>粗網格按輪廓最長邊分 78 格。每例使用獨立候選庫，數值不代表連續位置或精細合成的上限。</small>', 1100);
} finally {
  await browser.close();
}
