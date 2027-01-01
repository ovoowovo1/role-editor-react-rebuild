// node --import tsx scripts/reportDefaultV5.mjs
import fs from 'node:fs';
import sharp from 'sharp';
import { chromium } from 'playwright';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { decodePngFile, renderDecorations } from '../src/test/blackFillAudit.ts';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis.ts';
import { measure } from '../src/lib/conversion/black-fill-v2/qualityValidator.ts';
const dir = 'reports/default-v5/';
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const names = {
  hat: '帽子',
  egg: '蛋形',
  irregular: '不規則',
  ribbon: '細長曲線',
  concave: '凹形',
  contrast: '高對比底色'
};
const pct = x => (100 * x).toFixed(2) + '%';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
const page = await browser.newPage({ viewport: { width: 1000, height: 600 }, deviceScaleFactor: 1.5 });
const result = [],
  samples = { before: [], after: [] };
const median = values => {
  const a = values.slice().sort((x, y) => x - y);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
};
try {
  for (const count of [40, 25]) {
    let html =
      '<meta charset="utf-8"><style>body{font:16px Microsoft JhengHei,sans-serif;color:#163452;background:#eef3f8;margin:22px}section{display:grid;grid-template-columns:155px 1fr 1fr 1fr;align-items:center;text-align:center;padding:8px;background:white;margin:6px 0;border-radius:10px}img{width:100%;height:133px;object-fit:contain;display:block;margin-bottom:6px}b{display:block;margin-bottom:8px}small{font-size:14px;color:#486783}h2{margin:0 0 10px}</style><h2>Skydow　' +
      (count === 40 ? '預設 40 張參考值' : '上限 25 張') +
      '　｜　每次搜尋 180 秒</h2>只顯示填黑層。綠色為新增純黑，橙色為失去純黑，紫色為藏色區。<section><b>輪廓</b><b>更新前</b><b>更新後</b><b>逐點差異</b></section>';
    for (const [id, name] of Object.entries(names)) {
      const s = analyzeShape(fillCases[id], 60),
        g = makeGrid(s.polygon, s.dump, Math.max(s.extent / 1280, Math.min(1 / 12, s.extent / 320)));
      const img = async px =>
        '<img src="data:image/png;base64,' +
        (
          await sharp(Buffer.from(px), { raw: { width: g.width, height: g.height, channels: 4 } })
            .png()
            .toBuffer()
        ).toString('base64') +
        '">';
      const masks = [],
        rows = [];
      const timings = JSON.parse(fs.readFileSync(dir + 'preview-' + id + '-' + count + '.json', 'utf8'));
      let cells = '';
      for (const version of ['before', 'after']) {
        const v = JSON.parse(fs.readFileSync(dir + [version, id, count].join('-') + '.json', 'utf8')),
          r = v.best;
        const px = renderDecorations(r.decorations, parts, atlas, g.x, g.y, g.width, g.height, g.step);
        const mask = new Uint8Array(g.zone.length),
          check = measure(px, g, 32, mask);
        if (check.coveredRatio !== r.coveredRatio || check.spillSamples || check.leakSamples !== r.leakSamples || (count === 25 && r.decorations.length > 25))
          throw Error(id);
        masks.push(mask);
        rows.push(v);
        samples[version].push(...timings[version]);
        result.push([
          name,
          count,
          version,
          v.first,
          pct(v.initial),
          pct(r.coveredRatio),
          r.decorations.length,
          r.leakSamples,
          r.spillSamples,
          r.exposedSamples,
          r.backgroundLoss,
          v.phases.contour ?? '',
          v.phases.patch ?? '',
          v.phases.compact ?? '',
          median(timings[version])
        ]);
        cells += '<div>' + (await img(px)) + pct(r.coveredRatio) + '　' + r.decorations.length + ' 張</div>';
      }
      const diff = Buffer.alloc(g.zone.length * 4);
      for (let i = 0; i < g.zone.length; i++) {
        const a = masks[0][i] & 1,
          b = masks[1][i] & 1;
        diff.writeUInt32BE(
          g.zone[i] === 0 ? 0xffffffff : g.zone[i] === 2 ? 0xa387caff : a && b ? 0xc2cfdbff : a ? 0xe66027ff : b ? 0x00936fff : 0xf0f3f6ff,
          4 * i
        );
      }
      const d = 100 * (rows[1].best.coveredRatio - rows[0].best.coveredRatio);
      html +=
        '<section><div><b>' +
        name +
        '</b><small>首次預覽（毫秒）<br>' +
        rows[0].first +
        ' → ' +
        rows[1].first +
        '</small></div>' +
        cells +
        '<div>' +
        (await img(diff)) +
        (d > 0 ? '+' : '') +
        d.toFixed(2) +
        ' 個百分點</div></section>';
    }
    await page.setContent(html);
    await page.screenshot({ path: dir + 'compare-' + count + '.png', fullPage: true });
  }
} finally {
  await browser.close();
}
const header = '案例,參考或上限,版本,首次預覽ms,首次覆蓋率,180秒覆蓋率,張數,雜色點,外溢點,露底點,底色損失,輪廓啟動ms,V5啟動ms,減層啟動ms,交替測試預覽中位數ms';
fs.writeFileSync(dir + 'metrics.csv', '\uFEFF' + [header, ...result.map(r => r.join(','))].join('\r\n'));
console.log('Preview medians', median(samples.before), median(samples.after));
console.log(result.map(r => r.slice(0, 10).join(' ')).join('\n'));
