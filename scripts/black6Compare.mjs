import sharp from 'sharp';
import fs from 'node:fs';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { decodePngFile, renderDecorations } from '../src/test/blackFillAudit.ts';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis.ts';
import { measure } from '../src/lib/conversion/black-fill-v2/qualityValidator.ts';
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const dir = 'reports/black-fill-visuals/';
import { chromium } from 'playwright';
{
  const out = dir + 'V6/';
  const titles = { hat: '帽子', egg: '蛋形', ribbon: '細長曲線', concave: '凹形', irregular: '不規則輪廓' };
  const rows = [];
  for (const id of ['hat', 'egg', 'irregular']) {
    const s = analyzeShape(fillCases[id], 60),
      g = makeGrid(s.polygon, s.dump, Math.max(s.extent / 1280, Math.min(1 / 12, s.extent / 320)));
    const path = s.polygon.map(p => ((p.x - g.x) / g.step).toFixed(2) + ',' + ((p.y - g.y) / g.step).toFixed(2)).join(' ');
    const versions = [],
      masks = [];
    const png = async data =>
      'data:image/png;base64,' +
      (
        await sharp(Buffer.from(data), { raw: { width: g.width, height: g.height, channels: 4 } })
          .png()
          .toBuffer()
      ).toString('base64');
    for (const mode of ['V5', 'V6-experiment']) {
      const all = parseRoleBytes(fs.readFileSync(dir + mode + '/Skydow-' + id + '-' + mode + '.twrole')).role.decorations;
      const layers = all.slice(0, 25);
      const data = renderDecorations(layers, parts, atlas, g.x, g.y, g.width, g.height, g.step);
      const mask = new Uint8Array(g.zone.length);
      const r = measure(data, g, 32, mask);
      masks.push(mask);
      versions.push({
        url: await png(renderDecorations(all, parts, atlas, g.x, g.y, g.width, g.height, g.step)),
        pct: (100 * r.coveredRatio).toFixed(2),
        count: layers.length
      });
    }
    const pixels = Buffer.alloc(g.zone.length * 4);
    let gain = 0,
      lost = 0;
    for (let i = 0; i < g.zone.length; i++) {
      const a = masks[0][i] & 1,
        b = masks[1][i] & 1;
      if (a && !b) lost++;
      if (!a && b) gain++;
      const color = g.zone[i] === 0 ? 'ffffff' : g.zone[i] === 2 ? '9873cf' : a && b ? 'b5c5d3' : a ? 'e85c29' : b ? '008975' : 'eef2f6';
      pixels.writeUInt32BE(parseInt(color + 'ff', 16), 4 * i);
    }
    rows.push({
      id,
      title: titles[id] + '　目標 ' + (id === 'irregular' ? 93 : 90) + '%',
      path,
      w: g.width,
      h: g.height,
      versions,
      gain,
      lost,
      diff: await png(pixels),
      change: (((gain - lost) * 100) / g.total).toFixed(2)
    });
  }
  function compare(rows, detail) {
    const labels = detail ? ['V4', '遮蓋關係圖', '關係圖 ＋ ML', 'V4.1 匯出檔'] : ['V5 最佳', 'V6 獨立搜尋', '純黑覆蓋差異'];
    return `<!doctype html><meta charset=utf-8><style>
body{font:17px "Segoe UI","Microsoft JhengHei";color:#1b364b;background:#f0f4f8;padding:24px;margin:0;font-variant-numeric:tabular-nums}header,footer,.bar{display:flex;justify-content:space-between;align-items:center}h1{font-size:27px;margin:0}.sub,footer{font-size:15px;color:#4d657a}section{background:white;border-radius:12px;overflow:hidden;margin-bottom:13px}.bar{padding:7px 20px;font-weight:700;background:#dde7f0;font-size:18px}.grid{display:grid;text-align:center;grid-template-columns:repeat(${labels.length},1fr);padding:12px 0;align-items:center}.titles{font-weight:bold;font-size:19px}svg{width:100%;display:block;margin-bottom:4px}strong,b{color:#007864}em{font-style:normal;color:#c14721}.grid div+div{border-left:1px solid #edf1f4}
</style><header><h1>Skydow　自動填黑${detail ? '方法比較' : '覆蓋差異'}</h1><span class="sub">綠色為新增覆蓋，橙色為減少覆蓋</span></header><div class="grid titles">${labels.map(l => `<span>${l}</span>`).join('')}</div>${rows.map(s => `<section><div class="bar">${s.title}<b>${Number(s.change) > 0 ? '+' : ''}${s.change} 個百分點</b></div><div class="grid">${(detail ? [0, 1, 2, 3] : [0, 1, 4]).map(i => `<div><svg height="${s.id === 'ribbon' ? 128 : s.id === 'hat' ? 250 : 226}" viewBox="0 0 ${s.w} ${s.h}"><image href="${i === 4 ? s.diff : s.versions[i].url}" width="${s.w}" height="${s.h}"/><polygon points="${s.path}" fill="none" vector-effect="non-scaling-stroke" stroke="#6187a3" stroke-dasharray="3 3"/></svg>${i === 4 ? `<b>新增 ${s.gain} 點</b>　<em>減少 ${s.lost} 點</em>` : `<span style="${i === 1 ? 'color:#007864;font-weight:bold' : ''}">${s.versions[i].count} 張　${s.versions[i].pct}%</span>`}</div>`).join('')}</div></section>`).join('')}
<footer><span>帽子含原底層。兩版各 25 張填黑層，填黑外溢皆為零。</span>${detail ? '每種方法固定搜尋一輪。' : '紫色為藏色區，灰藍色為共同填黑區。'}</footer>`;
  }
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  });
  for (const detail of [false]) {
    const page = await browser.newPage({ viewport: { width: detail ? 1130 : 960, height: 600 }, deviceScaleFactor: 2 });
    await page.setContent(compare(rows, detail));
    for (const scale of ['css', 'device'])
      await page.screenshot({
        path: out + (detail ? 'methods' : 'compare') + (scale === 'css' ? '-preview' : '') + '.png',
        scale,
        fullPage: true
      });
    await page.close();
  }
  await browser.close();
}
{
  const out = dir + 'V6/';
  const titles = { hat: '帽子', egg: '蛋形', ribbon: '細長曲線', concave: '凹形', irregular: '不規則輪廓' };
  const rows = [];
  for (const id of ['hat', 'egg', 'irregular']) {
    const s = analyzeShape(fillCases[id], 60),
      g = makeGrid(s.polygon, s.dump, Math.max(s.extent / 1280, Math.min(1 / 12, s.extent / 320)));
    const path = s.polygon.map(p => ((p.x - g.x) / g.step).toFixed(2) + ',' + ((p.y - g.y) / g.step).toFixed(2)).join(' ');
    const versions = [],
      masks = [];
    const png = async data =>
      'data:image/png;base64,' +
      (
        await sharp(Buffer.from(data), { raw: { width: g.width, height: g.height, channels: 4 } })
          .png()
          .toBuffer()
      ).toString('base64');
    for (const mode of ['V5', 'V6-experiment']) {
      const all = parseRoleBytes(fs.readFileSync(dir + mode + '/Skydow-' + id + '-' + mode + '.twrole')).role.decorations;
      const layers = all.slice(0, 25);
      const data = renderDecorations(layers, parts, atlas, g.x, g.y, g.width, g.height, g.step);
      const mask = new Uint8Array(g.zone.length);
      const r = measure(data, g, 32, mask);
      masks.push(mask);
      versions.push({
        url: await png(renderDecorations(all, parts, atlas, g.x, g.y, g.width, g.height, g.step)),
        pct: (100 * r.coveredRatio).toFixed(2),
        count: layers.length
      });
    }
    const pixels = Buffer.alloc(g.zone.length * 4);
    let gain = 0,
      lost = 0;
    for (let i = 0; i < g.zone.length; i++) {
      const a = masks[0][i] & 1,
        b = masks[1][i] & 1;
      if (a && !b) lost++;
      if (!a && b) gain++;
      const color = g.zone[i] === 0 ? 'ffffff' : g.zone[i] === 2 ? '9873cf' : a && b ? 'b5c5d3' : a ? 'e85c29' : b ? '008975' : 'eef2f6';
      pixels.writeUInt32BE(parseInt(color + 'ff', 16), 4 * i);
    }
    const w = Math.floor(g.width * 0.31),
      h = Math.floor(g.height * 0.31);
    let crop,
      peak = -1;
    for (let y = 0; y <= g.height - h; y += 5)
      for (let x = 0; x <= g.width - w; x += 5) {
        let n = 0;
        for (let j = y; j < y + h; j++)
          for (let k = x; k < x + w; k++) {
            const i = j * g.width + k;
            n += (masks[0][i] ^ masks[1][i]) & 1;
          }
        if (n > peak) {
          peak = n;
          crop = [x, y, w, h].join(' ');
        }
      }
    rows.push({
      crop,
      id,
      title: titles[id] + '　目標 ' + (id === 'irregular' ? 93 : 90) + '%',
      path,
      w: g.width,
      h: g.height,
      versions,
      gain,
      lost,
      diff: await png(pixels),
      change: (((gain - lost) * 100) / g.total).toFixed(2)
    });
  }
  function compare(rows, detail) {
    const labels = detail ? ['V4', '遮蓋關係圖', '關係圖 ＋ ML', 'V4.1 匯出檔'] : ['V5 最佳', 'V6 獨立搜尋', '純黑覆蓋差異'];
    return `<!doctype html><meta charset=utf-8><style>
body{font:17px "Segoe UI","Microsoft JhengHei";color:#1b364b;background:#f0f4f8;padding:24px;margin:0;font-variant-numeric:tabular-nums}header,footer,.bar{display:flex;justify-content:space-between;align-items:center}h1{font-size:27px;margin:0}.sub,footer{font-size:15px;color:#4d657a}section{background:white;border-radius:12px;overflow:hidden;margin-bottom:13px}.bar{padding:7px 20px;font-weight:700;background:#dde7f0;font-size:18px}.grid{display:grid;text-align:center;grid-template-columns:repeat(${labels.length},1fr);padding:12px 0;align-items:center}.titles{font-weight:bold;font-size:19px}svg{width:100%;display:block;margin-bottom:4px}strong,b{color:#007864}em{font-style:normal;color:#c14721}.grid div+div{border-left:1px solid #edf1f4}
</style><header><h1>Skydow　自動填黑${detail ? '方法比較' : '邊緣放大'}</h1><span class="sub">綠色為新增覆蓋，橙色為減少覆蓋</span></header><div class="grid titles">${labels.map(l => `<span>${l}</span>`).join('')}</div>${rows.map(s => `<section><div class="bar">${s.title}<b>${Number(s.change) > 0 ? '+' : ''}${s.change} 個百分點</b></div><div class="grid">${(detail ? [0, 1, 2, 3] : [0, 1, 4]).map(i => `<div><svg height="${s.id === 'ribbon' ? 128 : s.id === 'hat' ? 250 : 226}" preserveAspectRatio="xMidYMid slice" viewBox="${s.crop}"><image href="${i === 4 ? s.diff : s.versions[i].url}" width="${s.w}" height="${s.h}"/><polygon points="${s.path}" fill="none" vector-effect="non-scaling-stroke" stroke="#6187a3" stroke-dasharray="3 3"/></svg>${i === 4 ? `<b>新增 ${s.gain} 點</b>　<em>減少 ${s.lost} 點</em>` : `<span style="${i === 1 ? 'color:#007864;font-weight:bold' : ''}">${s.versions[i].count} 張　${s.versions[i].pct}%</span>`}</div>`).join('')}</div></section>`).join('')}
<footer><span>數字為全圖統計，畫面放大顯示變化最集中的區域。</span>${detail ? '每種方法固定搜尋一輪。' : '紫色為藏色區，灰藍色為共同填黑區。'}</footer>`;
  }
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  });
  for (const detail of [false]) {
    const page = await browser.newPage({ viewport: { width: detail ? 1130 : 960, height: 600 }, deviceScaleFactor: 2 });
    await page.setContent(compare(rows, detail));
    for (const scale of ['css', 'device'])
      await page.screenshot({
        path: out + (detail ? 'methods' : 'edges') + (scale === 'css' ? '-preview' : '') + '.png',
        scale,
        fullPage: true
      });
    await page.close();
  }
  await browser.close();
}
