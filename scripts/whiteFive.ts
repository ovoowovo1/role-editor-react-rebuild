// Replay saved editor previews and the best 500-layer sweep layouts.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createVerifier } from '../src/lib/conversion/black-fill-v2/precision';
import { analyzeShape } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { describe } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { restoreSeedStack } from '../src/lib/conversion/black-fill-v2/solver';
import { ensureBlackFillWasm } from '../src/lib/conversion/black-fill-v2/wasmKernel';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { chromium } from 'playwright';
import { outline } from '../src/test/blackFillFixtures';
import type { FillRequest } from '../src/lib/conversion/black-fill-v2/types';
import { buildBlackAreaFillDiagnostics, stringifyDiagnostics } from '../src/lib/conversion/blackAreaFillDiagnostics';

// Match the worker's actual Canvas alpha conversion, including rounding.
const chrome = await chromium.launch({ channel: 'chrome', headless: true });
const image = await (async () => {
  try {
    const page = await chrome.newPage();
    return await page.evaluate(async src => {
      const pic = new Image();
      pic.src = src;
      await pic.decode();
      const { width, height } = pic;
      const ctx = new OffscreenCanvas(width, height).getContext('2d')!;
      ctx.drawImage(pic, 0, 0);
      const bytes = ctx.getImageData(0, 0, width, height).data;
      let binary = '';
      for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
      return { width, height, raw: btoa(binary) };
    }, 'data:image/png;base64,' + readFileSync('public/assets/gaf/decorations.png').toString('base64'));
  } finally {
    await chrome.close();
  }
})();
const atlas = { width: image.width, height: image.height, rgba: new Uint8Array(Buffer.from(image.raw, 'base64')) };
const json = (path: string) => JSON.parse(readFileSync('reports/' + path + '.json', 'utf8'));
const folder = 'reports/white-five';
mkdirSync(folder, { recursive: true });
await ensureBlackFillWasm();
const lines = [
  '# 第五輪填白驗證',
  '',
  '從第四輪保存的配置續算，以 Chrome Canvas 解碼素材，使用 8 倍取樣重新載入。色偏上限 0.02%，溢出須為零。',
  '',
  '| 案例 | 起始覆蓋率 | 件數 | 本輪覆蓋率 | 完整輪廓 | 色偏取樣 | 溢出 | 99% |',
  '|---|---:|---:|---:|---:|---:|---:|---:|'
];
for (const id of ['third-old-exchange', 'third-new-exchange', 'royal-new-exchange', 'royal-old-exchange', 'third-U-fresh', 'royal-U-strong']) {
  const [side, shape] = id.split('-'),
    camp = side === 'royal' ? 'royal' : 'third';
  if (process.env.WHITE_MAP && shape !== 'U') continue;
  const key = side + '-' + shape;
  const base = json('white-swap/' + id);
  const draft = {
    target: outline(base.target.pins),
    dump: outline(base.dumps[0].pins, 'd'),
    activeZone: 'target' as const
  };
  const parts = filterPartOptionsByCamp('deco', camp);
  const code = camp === 'third' ? 'third_deco_45' : 'royal_deco_47';
  const options = {
    ...base.options,
    positionRange: 60,
    minDecoScale: 0.05,
    maxLayerCount: 500,
    preferredLayerCount: 500,
    unlimitedBudget: false,
    whiteLimit: 500,
    maxLeakRatio: 0.0002,
    blackThreshold: 16,
    targetCoverage: 1,
    concentrateCyan: camp === 'third'
  };
  const req: FillRequest = { draft, parts, atlas, options, whiteCamp: camp, mode: 'search' };
  const material = describe(parts.find(p => p.code === code)!, req, 0)!;
  const verifier = createVerifier(req, analyzeShape(draft, 60)!, 128, [material], async () => {});

  const paths = process.argv
    .slice(2)
    .map(dir => dir + '/' + id + '.preview')
    .filter(path => existsSync('reports/' + path + '.json'));
  if (existsSync(folder + '/' + key + '.json')) paths.push('white-five/' + key);
  const preview = [base, ...paths.map(json)].sort((a, b) => b.result.coveredRatio - a.result.coveredRatio)[0];
  const selected = { rows: preview.decorations.rows, coverage: preview.result.coveredRatio };
  if (!selected.rows.length || selected.rows.length > 500) throw Error(key);
  const layers = selected.rows.map(([c, x, y, scaleX, scaleY, rotation]: [string, number, number, number, number, number], i: number) => {
    if (c !== code) throw Error('Unexpected material');
    return {
      code: c,
      x,
      y,
      scaleX,
      scaleY,
      rotation,
      assetId: material.part.id,
      id: String(i),
      opacity: 1,
      visible: true,
      name: c
    };
  });
  const checked = await verifier.check(restoreSeedStack(layers, [material], req));
  if (typeof checked === 'string') throw Error(key + ' ' + checked);
  const r = checked.result,
    v = r.verification!;
  if (v.scale !== 8 || r.spillSamples || r.leakRatio > 0.0002 || Math.abs(r.coveredRatio - selected.coverage) > 1e-10)
    throw Error(key + ' replay mismatch ' + r.coveredRatio + ' vs ' + selected.coverage);
  const file = key + '.json';
  if (!existsSync(folder + '/' + file) || json('white-five/' + key).result.coveredRatio < r.coveredRatio)
    writeFileSync(folder + '/' + file, stringifyDiagnostics(buildBlackAreaFillDiagnostics({ draft, whiteCamp: camp, options, result: r })));
  const title = (camp === 'third' ? '第三勢力' : '皇家') + { U: ' U 形', new: '新凸形', old: '舊凸形' }[shape];
  const source = (100 * base.result.coveredRatio).toFixed(3) + '%';
  lines.push(
    '| ' +
      [
        '[' + title + '](' + file + ')',
        source,
        layers.length,
        (100 * r.coveredRatio).toFixed(3) + '%',
        ((100 * v.fullCovered!) / (v.total + v.excludedBoundary!)).toFixed(3) + '%',
        r.leakSamples,
        r.spillSamples,
        r.coveredRatio >= 0.99 ? '通過' : '未達'
      ].join(' | ') +
      ' |'
  );
  console.log(lines.at(-1));
  if (process.env.WHITE_MAP) {
    const g = verifier.grid,
      cells = verifier.mask(checked),
      step = Math.ceil(g.width / 48);
    for (let y = 0; y < g.height; y += step * 2) {
      let row = '';
      for (let x = 0; x < g.width; x += step) {
        let n = 0,
          miss = 0;
        for (let j = y; j < Math.min(y + step * 2, g.height); j += 3)
          for (let i = x; i < Math.min(g.width, x + step); i += 3) {
            const k = j * g.width + i;
            if (g.zone[k] === 1) {
              n++;
              if (cells[k] !== 2) miss++;
            }
          }
        row += !n ? ' ' : !miss ? '.' : miss / n < 0.2 ? '+' : miss / n < 0.8 ? 'o' : '#';
      }
      console.log(row);
    }
  }
}
if (!process.env.WHITE_MAP) writeFileSync(folder + '/results.md', lines.join('\n') + '\n');
