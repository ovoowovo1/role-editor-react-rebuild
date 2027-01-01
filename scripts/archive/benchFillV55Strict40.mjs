import fs from 'node:fs';
import sharp from 'sharp';
import { chromium } from 'playwright';
import { solveBlackFill, repairBlackFill } from '../src/lib/conversion/black-fill-v2/solver.ts';
import { fillCases } from '../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../src/mock/options.ts';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport.ts';
import { decodePngFile, renderDecorations } from '../src/test/blackFillAudit.ts';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis.ts';
import { measure, visibleFlags, isExposed } from '../src/lib/conversion/black-fill-v2/qualityValidator.ts';
import { backdropPixels } from '../src/lib/conversion/black-fill-v2/backdrop.ts';
import { detectLines } from '../src/lib/conversion/black-fill-v2/lineRepair.ts';

const names = {
  hat: '帽子',
  egg: '蛋形',
  irregular: '不規則',
  ribbon: '細長曲線',
  concave: '凹形',
  contrast: '高對比底色'
};
const v54Dir = 'reports/v54-strict40/';
const dir = 'reports/v55-strict40/';
fs.mkdirSync(dir, { recursive: true });

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const base = parts.find(p => p.code === 'skydow_deco_302');
const options = {
  preferredLayerCount: 40,
  maxLayerCount: 40,
  blackThreshold: 32,
  positionRange: 60,
  targetCoverage: 0.99
};

const pct = x => `${(100 * x).toFixed(2)}%`;
const rows = [];
let html =
  '<meta charset="utf-8"><style>body{font:16px Microsoft JhengHei,sans-serif;color:#163452;background:#eef3f8;margin:22px}section{display:grid;grid-template-columns:150px repeat(4,1fr);align-items:center;text-align:center;padding:8px;background:white;margin:6px 0;border-radius:10px}img{width:100%;height:132px;object-fit:contain;display:block;margin-bottom:6px}b{display:block;margin-bottom:8px}small{font-size:13px;color:#486783}h2{margin:0 0 10px}</style><h2>Skydow　｜　V5.4 vs V5.5（嚴格上限 ≤ 40 張）·　每組 90 秒</h2>藍綠色為色線，紫色為非黑素材，黃色為透色，紅色為缺口，橙色為藏色區。<section><b>案例 / 首次預覽</b><b>V5.4 合成</b><b>V5.4 色線</b><b>V5.5 合成</b><b>V5.5 色線</b></section>';

for (const [id, name] of Object.entries(names)) {
  const underlay =
    id === 'hat'
      ? parseRoleBytes(fs.readFileSync('reports/black-fill-visuals/V5/Skydow-hat-V5.twrole')).role.decorations.slice(25)
      : id === 'contrast' && base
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
  const start = performance.now();
  let first;
  let best = null;
  const req = { draft: fillCases[id], parts, atlas, underlay, options };
  const searchResult = await solveBlackFill(req, {
    stop: () => performance.now() - start >= 75000,
    onProgress: p => {
      const ms = performance.now() - start;
      if (p.best && ms <= 75000) {
        first ??= Math.round(ms);
        best = p.best;
      }
    }
  });
  best = searchResult ?? best;
  if (best && (best.leakSamples > 0 || (best.visibleColorSamples ?? 0) > 0 || best.exposedSamples > 0 || best.coveredRatio < options.targetCoverage)) {
    const repaired = await repairBlackFill(req, best.decorations, {
      stop: () => performance.now() - start >= 90000
    });
    if (
      repaired &&
      repaired.decorations.length <= 40 &&
      repaired.coveredRatio >= best.coveredRatio &&
      (repaired.visibleColorSamples ?? repaired.leakSamples) <= (best.visibleColorSamples ?? best.leakSamples) &&
      repaired.leakSamples <= best.leakSamples &&
      repaired.exposedSamples <= best.exposedSamples
    ) {
      best = repaired;
    }
  }
  if (!best) throw Error(`Missing result for ${id}`);
  if (best.decorations.length > 40) throw Error(`Layer count exceeded 40 for ${id}: ${best.decorations.length}`);
  fs.writeFileSync(`${dir}v55-${id}-90.json`, JSON.stringify({ version: 'v55-strict40', id, time: 90, first, best }));

  const s = analyzeShape(fillCases[id], 60);
  const g = makeGrid(s.polygon, s.dump, Math.max(s.extent / 1280, Math.min(1 / 12, s.extent / 320)));
  const bg = await backdropPixels({ parts, underlay, atlas }, g, () => undefined);
  const img = async buf =>
    '<img src="data:image/png;base64,' +
    (
      await sharp(buf, { raw: { width: g.width, height: g.height, channels: 4 } })
        .png()
        .toBuffer()
    ).toString('base64') +
    '">';
  let cells = '';
  const firsts = [];
  for (const [ver, file] of [
    ['v54-strict40', `${v54Dir}v54-${id}-90.json`],
    ['v55-strict40', `${dir}v55-${id}-90.json`]
  ]) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const r = data.best;
    firsts.push(data.first);
    const px = renderDecorations(r.decorations, parts, atlas, g.x, g.y, g.width, g.height, g.step);
    const mask = new Uint8Array(g.zone.length);
    const check = measure(px, g, 32, mask);
    const colors = Buffer.alloc(px.length);
    const full = Buffer.alloc(px.length);
    let visible = 0;
    let exposed = 0;
    for (let i = 0; i < mask.length; i++) {
      const k = i * 4;
      const a = px[k + 3];
      const flags = visibleFlags(px[k], px[k + 1], px[k + 2], a, 32, bg, k);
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
    const row = [
      name,
      ver,
      data.first,
      r.decorations.length,
      pct(r.coveredRatio),
      pct(check.coveredRatio),
      check.spillSamples,
      check.leakSamples,
      r.exposedSamples,
      visible,
      exposed,
      lines.length,
      Number(length.toFixed(2))
    ];
    rows.push(row);
    if (ver === 'v55-strict40') console.log('[V55-STRICT40]', row.join(' '));
    cells += `<div>${await img(full)}${pct(check.coveredRatio)}　${r.decorations.length} 張</div><div>${await img(colors)}色線 ${lines.length}　長 ${length.toFixed(2)}</div>`;
  }
  html += `<section><div><b>${name}</b><small>${firsts.join(' → ')} ms</small></div>${cells}</section>`;
}

const header = '案例,版本,首次預覽ms,張數,求解器覆蓋率,同標準重算覆蓋率,重算外溢,重算素材雜色,原透色指標,合成非黑,其中透色,色線數,總長度';
fs.writeFileSync(`${dir}metrics-90.csv`, `\uFEFF${[header, ...rows.map(r => r.join(','))].join('\r\n')}`);

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 600 }, deviceScaleFactor: 2 });
  await page.setContent(html);
  await page.screenshot({ path: `${dir}compare-90.png`, fullPage: true });
} finally {
  await browser.close();
}
