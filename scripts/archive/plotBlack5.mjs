import { chromium } from 'playwright';
import fs from 'node:fs';
const d = 'reports/black-fill-visuals/',
  data = JSON.parse(fs.readFileSync(d + 'V5-data/learning.json', 'utf8'));
const x = [110, 466, 824],
  series = [...new Set(data.curve.map(r => r.size).filter(Boolean))];
const models = [
  ['geo', '幾何評分', '#64748b'],
  ['numeric', '數值模型', '#cc580c'],
  ['cnn', 'CNN', '#087971'],
  ['loop', 'CNN 自我改善', '#6654b2']
];
function chart(key, title) {
  const shapes = [];
  const top = Math.max(...data.curve.map(r => r[key])) * 1.18;
  for (let j = 0; j <= 4; j++) {
    const y = 255 - j * 56;
    shapes.push('<path d="M85 ' + y + 'h790" stroke="#dce4e9"/><text x="72" y="' + (y + 5) + '" text-anchor="end">' + ((j * top) / 4).toFixed(4) + '</text>');
  }
  for (const [i, n] of series.entries()) shapes.push('<text x="' + x[i] + '" y="284" text-anchor="middle">' + n.toLocaleString('en-US') + '</text>');
  for (const [m, label, c] of models) {
    const p = series
      .map((n, i) => {
        const v = data.curve.find(r => r.model === m && (r.size === 0 || r.size === n));
        if (!v) return;
        const y = 255 - (224 * v[key]) / top;
        shapes.push('<circle cx="' + x[i] + '" cy="' + y + '" r="5" fill="' + c + '"/>');
        return x[i] + ',' + y;
      })
      .filter(Boolean);
    shapes.push('<polyline fill="none" stroke="' + c + '" stroke-width="2.5" points="' + p.join(' ') + '"/>');
  }
  return '<section><h2>' + title + '</h2><svg width="900" height="302">' + shapes.join('') + '</svg></section>';
}
const html =
  '<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:24px;color:#21394c;font:16px Segoe UI,Microsoft JhengHei;background:#eff4f7}h1{font-size:27px;margin:0}section{margin:16px 0 0;background:white;padding:16px 18px;border-radius:10px}h2{font-size:19px;margin:0}svg{font-size:15px;fill:#526575}b{margin-right:30px}footer{margin-top:12px;font-size:15px}</style><h1>Skydow V5　訓練資料量與候選排序表現</h1><p>橫軸為訓練布局數，縱軸為首選修改平均帶來的覆蓋率增益（百分點）。</p>' +
  models.map(([, label, c]) => '<b style="color:' + c + '">● ' + label + '</b>').join('') +
  chart('meanPP', '相同的 ' + data.n + ' 個獨立測試布局') +
  chart('highPP', '高覆蓋率測試族群（同一組 1,200 個布局）') +
  '<footer>每組 32 個候選。違規或沒有改善時增益計零。自我改善另含模型引導的重試樣本。</footer>';
const browser = await chromium.launch({
  headless: true,
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
try {
  const page = await browser.newPage({ viewport: { width: 985, height: 500 }, deviceScaleFactor: 2 });
  await page.setContent(html);
  for (const scale of ['css', 'device'])
    await page.screenshot({
      path: d + 'V5/learning' + (scale === 'css' ? '-preview' : '') + '.png',
      scale,
      fullPage: true
    });
} finally {
  await browser.close();
}
