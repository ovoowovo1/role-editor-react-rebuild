// Summarise exact checks. Failed candidates never count towards a minimum.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
const root = 'reports/white-sweep/';
const budgets = [300, 400, 500, 600, 700, 800, 999];
const rows = readdirSync(root)
  .filter(f => /^(third|royal)-(new|old|U)-(fresh|resume)(-steps)?-\d+\.json$/.test(f))
  .map(file => {
    const [camp, shape, mode, stage] = file.split('-');
    const data = JSON.parse(readFileSync(root + file, 'utf8'));
    const valid =
      data.valid === true &&
      data.spill === 0 &&
      data.rows?.length === data.budget &&
      data.rows.every((r: unknown[]) => r[0] === (camp === 'third' ? 'third_deco_45' : 'royal_deco_47'));
    if (data.valid && !valid) throw Error(file);
    return {
      camp,
      shape,
      mode,
      method: stage === 'steps' ? 'steps' : 'prefix',
      budget: data.budget,
      status: valid ? (data.coverage >= 0.99 ? 'pass' : 'below_target') : (data.reject ?? 'tint'),
      coverage: data.coverage,
      full: data.full,
      spill: data.spill,
      leaks: data.leaks,
      generationMs: data.generationMs,
      stepMs: data.optimizeMs ?? 0,
      verifyMs: data.verifyMs,
      file
    };
  });
if (!rows.length) throw Error('No measurements');
writeFileSync(root + 'measurements.csv', [Object.keys(rows[0]).join(','), ...rows.map(r => Object.values(r).join(','))].join('\n') + '\n');
const lines = [
  '# 填白件數測試',
  '',
  '數字為通過色偏與零溢出檢查的可填區覆蓋率（%）。以未四捨五入數值判定 99%。「拒絕」代表沒有合格候選，「—」代表尚未測量。',
  '',
  '| 陣營與輪廓 | 來源 | 方法 | ' + budgets.join(' | ') + ' | 最低達標件數 |',
  '|---|---|---|' + budgets.map(() => '---:|').join('') + '---:|'
];
for (const camp of ['third', 'royal'])
  for (const shape of ['U', 'new', 'old'])
    for (const mode of ['fresh', 'resume'])
      for (const method of ['prefix', 'steps']) {
        const group = rows.filter(r => r.camp === camp && r.shape === shape && r.mode === mode && r.method === method);
        if (!group.length) continue;
        const values = budgets.map(b => {
          const row = group.find(r => r.budget === b);
          return !row ? '—' : ['pass', 'below_target'].includes(row.status) ? (row.coverage * 100).toFixed(3) : '拒絕';
        });
        const min = budgets.find(b => group.some(r => r.budget === b && r.status === 'pass'));
        lines.push(
          '| ' +
            [camp === 'third' ? '第三勢力' : '皇家', shape === 'U' ? 'U 形' : shape === 'new' ? '新凸形' : '舊凸形'].join(' ') +
            ' | ' +
            [mode === 'fresh' ? '從零' : '舊配置', method === 'prefix' ? '保留上層' : '逐級重排', ...values, min ?? '未達標'].join(' | ') +
            ' |'
        );
      }
lines.push(
  '',
  '從零測試先以 WebGPU 生成 999 件，再依序取上層。舊配置使用原有的 999 件結果。逐級重排會在每個件數重新優化位置、角度與縮放。各列共用起始配置，並非每個件數都獨立從零搜尋。',
  '',
  '測試用 8 倍取樣，色偏上限為 0.02%。超過 500 件只供離線研究。最低達標件數僅限本次測量，無法證明理論下限。',
  '',
  'measurements.csv 另列完整覆蓋率、取樣數及毫秒耗時。generationMs 是各組共用的起始成本，stepMs 是當次縮減時間，verifyMs 是當次驗證時間。多組同時執行，耗時不可用來比較硬體。'
);
lines.push(
  '',
  '## U 形從零填白的編輯器預覽',
  '',
  '此測試使用編輯器的填白 Worker，在內部逐步減少件數，每次只驗證及顯示最多 500 件。下表另列最近一次保存的合格預覽，不代表已達 99%。',
  '',
  '| 陣營 | 件數 | 可填區覆蓋率 | 完整覆蓋率 | 色偏取樣 | 溢出取樣 |',
  '|---|---:|---:|---:|---:|---:|'
);
for (const camp of ['third', 'royal']) {
  const file = 'reports/' + camp + '-ladder500.json.preview.json';
  if (!existsSync(file)) continue;
  const { result: r, decorations: d } = JSON.parse(readFileSync(file, 'utf8'));
  const v = r.verification;
  if (
    v.scale !== 8 ||
    r.spillSamples ||
    r.leakSamples / v.total > 0.0002 ||
    d.rows.length > 500 ||
    d.rows.some(([code]: string[]) => code !== (camp === 'third' ? 'third_deco_45' : 'royal_deco_47'))
  )
    throw Error(file);
  lines.push(
    '| ' +
      [
        camp === 'third' ? '第三勢力' : '皇家',
        d.rows.length,
        ((100 * v.covered) / v.total).toFixed(3) + '%',
        ((100 * v.fullCovered) / (v.total + v.excludedBoundary)).toFixed(3) + '%',
        r.leakSamples,
        r.spillSamples
      ].join(' | ') +
      ' |'
  );
}
writeFileSync(root + 'results.md', lines.join('\n') + '\n');
console.log(rows.length, 'checks', rows.filter(r => r.status === 'pass').length, 'passed');
