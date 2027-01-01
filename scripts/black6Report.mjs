import fs from 'node:fs';
const root = 'reports/black-fill-visuals/',
  dst = root + 'V6/';
const read = k => JSON.parse(fs.readFileSync(root + k + '.json', 'utf8'));
const data = k => (fs.existsSync(root + 'V6-data/' + k + '.json') ? read('V6-data/' + k) : null);
const best = read('V6/audit'),
  test = read('V6-experiment/audit');
const names = ['帽子', '蛋形', '不規則輪廓'];
const pct = x => (x * 100).toFixed(3) + '%';
const delta = x => (x > 0 ? '+' : '') + (x * 100).toFixed(3);
const baseline = best.map(r => read('V42/' + r.id + '-v5best'));
const mean = rows => rows.reduce((a, r) => a + r.coveredRatio, 0) / rows.length;
const overview = [],
  methods = [],
  bounds = [],
  checks = [],
  details = [];
for (const [i, r] of best.entries()) {
  const id = r.id,
    name = names[i],
    base = baseline[i],
    v = test[i];
  const get = k => data(id + '-' + k);
  overview.push([
    name,
    pct(base.coveredRatio),
    pct(v.coveredRatio),
    delta(v.coveredRatio - base.coveredRatio),
    pct(r.coveredRatio),
    delta(r.coveredRatio - base.coveredRatio),
    r.origin === 'V5' ? 'V5' : 'V6'
  ]);
  for (const [label, a] of [
    ['交付', r],
    ['獨立搜尋', v]
  ]) {
    const grids = [a, ...a.dense];
    checks.push([
      name,
      label,
      a.count,
      ...grids.map(b => pct(b.coveredRatio)),
      grids.map(b => b.spillSamples).join(' / '),
      grids.map(b => b.leakSamples).join(' / '),
      a.exposed
    ]);
  }
  for (const m of ['control', 'C', 'B', 'BC', 'X', 'Y', 'Z', 'S', 'T', 'U', 'V', 'W']) {
    const direct = ['control', 'C'].includes(m),
      run = get(m + '-refine')?.at(-1),
      search = get(m + '-search');
    const raw = direct ? get(m) : get(m + '-diagnostic'),
      ok = direct ? null : get(m + '-legal');
    if (!raw && !run) continue;
    const stage = [];
    if (m === 'B' || m === 'BC') {
      for (const size of [20000, 50000, 100000]) {
        const pool = get(m + '-poses' + size),
          b = get(m + '-bounds').find(q => q.target === size);
        if (size === 100000) stage.push(pool.time);
        bounds.push([name, m, size, pool.materials, pct(b.support.union), pct(b.support.upper), pct(b.black.union), pct(b.black.upper), pool.time]);
      }
    }
    if (search) stage.push(search.elapsed);
    stage.push(direct ? raw.seconds : run.elapsed);
    methods.push([
      name,
      m,
      raw ? pct(raw.coveredRatio) : '—',
      raw?.leakSamples ?? '—',
      ok ? pct(ok.coveredRatio) : '—',
      ok ? delta(ok.coveredRatio - base.coveredRatio) : '—',
      stage.join(' + ')
    ]);
    details.push({
      id,
      method: m,
      stage,
      history: search?.history,
      refine: get(m + '-refine'),
      coarse: search?.archive.map(({ poses, ...v }) => v)
    });
  }
}
overview.push(['平均', pct(mean(baseline)), pct(mean(test)), delta(mean(test) - mean(baseline)), pct(mean(best)), delta(mean(best) - mean(baseline)), '']);
const table = (header, rows) => [header, header.map(() => '---'), ...rows].map(r => '| ' + r.join(' | ') + ' |').join('\n');
const doc = [
  '# Skydow 自動填黑 V6 可行性實驗',
  '2026-12-17。以歷來最佳 V5 自動布局為比較基準，獨立搜尋只使用輪廓、藏色區、素材和帽子原底層。暫停 CNN。三例目標依序為 90%、90%、93%。',
  table(['案例', 'V5', '獨立搜尋', '差值（百分點）', '交付', '差值（百分點）', '採用'], overview),
  '平均提升未達 1 個百分點，編輯器保留原演算法。沒有單例提升 0.5 點或平均提升 0.3 點，也未找到粗網格超過基準 2 點且能局部修復的布局。可行性測試後停止，沒有啟動兩小時延長或 GPU 精修。',
  '## 匯出後重新讀取',
  table(['案例', '版本', '填黑張數', '1/12', '1/24', '1/36', '外溢點', '雜色點', '標準底色透出點'], checks),
  '外溢、雜色按 1/12、1/24、1/36 排列。雜色點數上限只適用於標準網格。帽子另有一張原始底層。全畫面與填黑層分別逐像素比對匯出前後 RGBA，並重算底色透出和損失。全部交付均為 25 張，沒有減層。比較圖展示獨立實驗，交付檔逐例擇優。',
  '## 搜尋紀錄',
  table(['案例', '階段', '診斷最高覆蓋', '該組雜色', '符合比較限制', '相對 V5 百分點', '分段耗時（秒）'], methods),
  'control 和 C 是同一輪數的原素材池及全素材池單次對照，僅列原始數值。蛋形 C 使用 24 張。診斷最高值可能超過雜色、連續面積或底色透出限制。破折號代表沒有可報告的該類結果。V5 歷史最佳的生成時間不計入本輪。',
  'B 使用原 24 款，BC 使用擴充池。先按位元遮罩從上往下安排圖層，已選前景的聯集負責遮住後方雜色，再做貪婪、多分支搜尋與局部重建。BC 精修也比較符合張數的 C 起點。X 聯合替換，Y 局部修復，Z 單張收尾起步與交替貼邊，S 重選收尾，T 再修復，U 移植獨立搜尋的收尾鏈，V 連續精修，W 修復移植結果。',
  '時間為並行作業的各程序實測，B 和 BC 依序列生成、搜尋、精修，Z 重用 BC 候選，只列搜尋、精修。其餘為該階段耗時。各階段重用先前結果，運算預算不同，不能將差額解讀為單一技巧的因果效果。',
  '## 有限候選的覆蓋上界',
  table(['案例', '方法', '候選數', '素材數', '可見聯集', '25 張可見上界', '直接黑聯集', '25 張直接黑上界', '生成累計秒'], bounds),
  '熱力圖使用 BC 十萬候選，長邊 78 格。每個位置可由不同候選達成，聯集不代表同一布局。對每點取權重 u 介於 0 和 1，未分配權重總量加上最高 25 個加權遮罩面積，給出離散集合覆蓋的鬆弛上界。忽略雜色和順序。可見遮罩包括有貢獻的像素，直接黑使用單素材近似閾值，未計多層混色。這些數字不限制連續位置、精修後的布局或細網格實際渲染。',
  '## 素材分析',
  '114 款中 108 款有純黑像素。分析耗時 ' +
    data('material-seconds') +
    ' 秒。materials.csv 以純黑密度、黑邊深度與長度、轉角、尖角及收縮比例排序。曲率使用凸包轉角近似。素材兩兩測試旋轉、翻轉、非等比縮放後，opaqueFraction 表示對下層雜色的不透明遮蔽率，未扣除上層新雜色。chainTo10pct 是收縮至一成的估算。最後三欄為各輪廓最多 12 個大面積起點、同款收縮鏈中經標準網格驗證的最短零雜色前綴，最多 25 張。空白表示未找到，沒有證明全域最短。',
  '十萬候選的直接黑聯集都超過 97%，但 25 張與收尾順序同時受限。蛋形在交替貼邊後超過基準。帽子部分高覆蓋草稿的雜色集中於藏色區附近，替換收尾需要占用邊緣圖層。下一步值得先測試固定收尾成本下的聯合邊緣重排。'
].join('\n\n');
fs.writeFileSync(dst + 'report.md', doc + '\n');
fs.writeFileSync(dst + 'stages.json', JSON.stringify(details, null, 2));
console.log(overview, checks);
