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
const swap = process.env.WHITE_SWAP === '1';
const folder = swap ? 'reports/white-swap' : 'reports/white-guard';
mkdirSync(folder, { recursive: true });
await ensureBlackFillWasm();
const lines = swap
  ? [
      '# 第四輪填白驗證',
      '',
      '同一組 500 件配置，分別續算 60 秒，包含初始驗證。測試有並行負載，差值為單次觀測，不能代表硬體速度。U 形另列從零開始的一輪搜尋，時間不同。',
      '',
      '| 案例 | 來源 | 件數 | 可填區 | 完整輪廓 | 色偏取樣 | 溢出取樣 | 99% |',
      '|---|---|---:|---:|---:|---:|---:|---:|'
    ]
  : [
      '# 第三輪填白驗證',
      '',
      '以下結果以保存的圖層重新載入後，使用原本的 8 倍取樣驗證器量測。預覽與匯出均限制 500 件。色偏取樣上限為可填區的 0.02%，輪廓外零溢出。',
      '',
      '| 案例 | 來源 | 件數 | 可填區 | 完整輪廓 | 色偏取樣 | 溢出取樣 | 99% |',
      '|---|---|---:|---:|---:|---:|---:|---:|'
    ];
const log = ['case,source,coverage,full,leaks,spill,valid,optimization_ms,verification_ms'];
for (const camp of ['third', 'royal'] as const)
  for (const shape of ['new', 'old', 'U']) {
    if (process.argv[2] && shape !== process.argv[2]) continue;
    const key = camp + '-' + shape;
    const base = shape === 'U' ? json(camp + '-ladder500.json.preview') : json(key + '-999');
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
    const candidates = [];
    for (const variant of ['steps', 'lastcut', 'polish']) {
      const name = 'white-sweep/' + key + '-resume-' + variant + '-500';
      if (!existsSync('reports/' + name + '.json')) continue;
      const value = json(name);
      if (!swap)
        log.push([key, variant, value.coverage, value.full, value.leaks, value.spill, value.valid ?? false, value.optimizeMs, value.verifyMs].join(','));
      if (value.valid) candidates.push({ ...value, variant });
    }
    const cases = swap
      ? ['control', 'exchange', ...(shape === 'U' ? ['fresh'] : []), ...(shape === 'U' && camp === 'royal' ? ['strong'] : [])]
      : shape === 'U'
        ? ['guard500', 'guard-fresh']
        : ['best'];
    for (const tag of cases) {
      const preview = swap
        ? json(
            tag === 'strong'
              ? 'swap-gpu/royal-strong.timed'
              : tag === 'fresh'
                ? 'swap-gpu/' + camp + '-fresh.preview'
                : (tag === 'control' ? 'guard500-final/' : 'swap-gpu/') + key + '.timed'
          )
        : tag === 'best'
          ? null
          : json(camp + '-' + tag + '.json.preview');
      const selected = preview
        ? { rows: preview.decorations.rows, coverage: preview.result.coveredRatio, variant: tag }
        : candidates.sort((a, b) => b.coverage - a.coverage)[0];
      if (!selected || selected.rows.length > 500) throw Error(key);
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
      const file = key + '-' + tag + '.json';
      writeFileSync(folder + '/' + file, stringifyDiagnostics(buildBlackAreaFillDiagnostics({ draft, whiteCamp: camp, options, result: r })));
      const title = (camp === 'third' ? '第三勢力' : '皇家') + { U: ' U 形', new: '新凸形', old: '舊凸形' }[shape];
      const source = (
        {
          strong: '從 85.633% 續算',
          control: '原版續算',
          exchange: '新版續算',
          fresh: '新版從零',
          steps: '原逐級重排',
          lastcut: '保護遮色',
          polish: '保護遮色後微調',
          guard500: '編輯器續算',
          'guard-fresh': '編輯器從零'
        } as Record<string, string>
      )[selected.variant];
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
      if (swap)
        log.push(
          [
            key,
            tag,
            r.coveredRatio,
            v.fullCovered! / (v.total + v.excludedBoundary!),
            r.leakSamples,
            r.spillSamples,
            true,
            tag === 'fresh' ? '' : 60000,
            ''
          ].join(',')
        );
      console.log(lines.at(-1));
    }
  }
if (swap)
  lines.push(
    '',
    '皇家 U 形另從第三輪 85.633% 的舊配置續算 60 秒。其起點與 84.560% 的對照組不同。',
    '',
    '驗證使用 Chrome Canvas 解碼圖集，重新載入每份配置。色偏上限 0.02%，可填區覆蓋率以未四捨五入數值判定。所有結果只使用各陣營指定素材。'
  );
if (!swap)
  lines.push(
    '',
    '凸形從上輪同一 600 件配置比較原逐級重排、保護遮色和微調，取通過驗證的最高覆蓋率。U 形分別從零與從原 999 件配置續算。未通過色偏檢查的候選均已排除。',
    '',
    '各方法所需時間不同，測試有並行執行，無法視為等時效能比較。測量結果無法證明件數的理論極限。'
  );
writeFileSync(folder + '/results.md', lines.join('\n') + '\n');
writeFileSync(folder + '/trials.csv', log.join('\n') + '\n');
