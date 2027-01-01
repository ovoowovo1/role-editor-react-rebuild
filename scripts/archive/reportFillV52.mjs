// Run after benchDefaultV5.mjs with v50 and v51 bundles, 40 reference layers and 90 seconds.
import fs from 'node:fs';
import sharp from 'sharp';
import { chromium } from 'playwright';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { decodePngFile, renderDecorations } from '../src/test/blackFillAudit.ts';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis.ts';
import { measure, visibleFlags, isExposed } from '../src/lib/conversion/black-fill-v2/qualityValidator.ts';
import { backdropPixels } from '../src/lib/conversion/black-fill-v2/backdrop.ts';
import { detectLines } from '../src/lib/conversion/black-fill-v2/lineRepair.ts';
const time = Number(process.argv[2] || 300);
const dir = 'reports/v52/';
fs.mkdirSync(dir, { recursive: true });
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parts.find(p => p.code === 'skydow_deco_302');
const names = {
  hat: '帽子',
  egg: '蛋形',
  irregular: '不規則',
  ribbon: '細長曲線',
  concave: '凹形',
  contrast: '高對比底色'
};
const pct = x => (100 * x).toFixed(2) + '%';
const rows = [];
let html =
  '<meta charset="utf-8"><style>body{font:16px Microsoft JhengHei,sans-serif;color:#163452;background:#eef3f8;margin:22px}section{display:grid;grid-template-columns:145px repeat(4,1fr);align-items:center;text-align:center;padding:8px;background:white;margin:6px 0;border-radius:10px}img{width:100%;height:138px;object-fit:contain;display:block;margin-bottom:6px}b{display:block;margin-bottom:8px}small{font-size:14px;color:#486783}h2{margin:0 0 10px}</style><h2>Skydow　｜　連續色線　·　每組 ' +
  time +
  ' 秒</h2>藍綠色為偵測到的色線，紫色為其他非黑素材，黃色為其他透色，紅色為缺口，橙色為藏色區。<section><b>首次預覽</b><b>V5.1 合成</b><b>V5.1 色線</b><b>V5.2 合成</b><b>V5.2 色線</b></section>';
for (const [id, name] of Object.entries(names)) {
  const underlay =
    id === 'hat'
      ? parseRoleBytes(fs.readFileSync('reports/black-fill-visuals/V5/Skydow-hat-V5.twrole')).role.decorations.slice(25)
      : id === 'contrast'
        ? [
            {
              id: 'base',
              assetId: base.id,
              code: base.code,
              name: 'base',
              x: 0,
              y: 0,
              scaleX: 1,
              scaleY: 1,
              rotation: 0,
              visible: true,
              opacity: 1
            }
          ]
        : [];
  const s = analyzeShape(fillCases[id], 60),
    g = makeGrid(s.polygon, s.dump, Math.max(s.extent / 1280, Math.min(1 / 12, s.extent / 320)));
  const bg = await backdropPixels({ parts, underlay, atlas }, g, () => {});
  const img = async px =>
    '<img src="data:image/png;base64,' +
    (
      await sharp(Buffer.from(px), { raw: { width: g.width, height: g.height, channels: 4 } })
        .png()
        .toBuffer()
    ).toString('base64') +
    '">';
  let cells = '';
  const first = [];
  for (const version of ['v51', 'v52']) {
    const v = JSON.parse(fs.readFileSync(dir + version + '-' + id + '-' + time + '.json', 'utf8')),
      r = v.best;
    first.push(v.first);
    const px = renderDecorations(r.decorations, parts, atlas, g.x, g.y, g.width, g.height, g.step);
    const mask = new Uint8Array(g.zone.length),
      check = measure(px, g, 32, mask);
    const colors = Buffer.alloc(px.length),
      full = Buffer.alloc(px.length);
    let visible = 0,
      exposed = 0;
    for (let i = 0; i < mask.length; i++) {
      const k = i * 4,
        a = px[k + 3],
        flags = visibleFlags(px[k], px[k + 1], px[k + 2], a, 32, bg, k);
      if (g.zone[i] === 1 && flags) {
        mask[i] |= flags;
        visible++;
        if (isExposed(flags)) exposed++;
      }
      colors.writeUInt32BE(
        !g.zone[i] ? 0xffffffff : g.zone[i] === 2 ? 0xff851aff : isExposed(flags) ? 0xffcc00ff : flags ? 0xc314e2ff : mask[i] & 1 ? 0x0c1420ff : 0xf34a41ff,
        k
      );
      for (let c = 0; c < 3; c++) full[k + c] = Math.min(255, Math.round((px[k + c] * a) / 255 + (bg?.[k + c] ?? 0) * (1 - a / 255)));
      full[k + 3] = g.zone[i] ? 255 : 0;
    }
    const lines = detectLines(mask, g);
    const length = lines.reduce((sum, l) => sum + l.length, 0);
    for (const line of lines) for (const i of line.cells) colors.writeUInt32BE(0x00fcdcff, i * 4);
    if (version === 'v52' && length !== r.lineLength) throw Error('line mismatch ' + id + ' ' + length + ' ' + r.lineLength);
    const row = [
      name,
      version,
      v.first,
      r.decorations.length,
      pct(r.coveredRatio),
      pct(check.coveredRatio),
      check.spillSamples,
      check.leakSamples,
      r.exposedSamples,
      visible,
      exposed,
      lines.length,
      length
    ];
    if (
      check.coveredRatio !== r.coveredRatio ||
      check.leakSamples !== r.leakSamples ||
      check.spillSamples ||
      visible !== r.visibleColorSamples ||
      exposed !== r.exposedSamples
    )
      throw Error(JSON.stringify([row, r.visibleColorSamples, r.leakSamples]));
    rows.push(row);
    cells +=
      '<div>' +
      (await img(full)) +
      pct(check.coveredRatio) +
      '　' +
      r.decorations.length +
      ' 張</div><div>' +
      (await img(colors)) +
      '色線 ' +
      lines.length +
      '　長 ' +
      length.toFixed(2) +
      '</div>';
  }
  html += '<section><div><b>' + name + '</b><small>' + first.join(' → ') + ' ms</small></div>' + cells + '</section>';
}
const header = '案例,版本,首次預覽ms,張數,求解器覆蓋率,同標準重算覆蓋率,重算外溢,重算素材雜色,原透色指標,合成非黑,其中透色,色線數,總長度';
fs.writeFileSync(dir + 'metrics-' + time + '.csv', '\uFEFF' + [header, ...rows.map(row => row.join(','))].join('\r\n'));
console.log(rows.map(row => row.join(' ')).join('\n'));
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
try {
  const page = await browser.newPage({ viewport: { width: 1120, height: 600 }, deviceScaleFactor: 2 });
  await page.setContent(html);
  for (const scale of ['css', 'device'])
    await page.screenshot({
      path: dir + (scale === 'css' ? 'preview' : 'compare') + '-' + time + '.png',
      scale,
      fullPage: true
    });
} finally {
  await browser.close();
}
