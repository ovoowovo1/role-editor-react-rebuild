import { readFileSync, writeFileSync } from 'node:fs';

const dir = (process.env.COLLAB_BENCH_DIR ?? 'reports/collab') + '/';
const read = version => JSON.parse(readFileSync(dir + version + '.json', 'utf8'));
const before = read('before'),
  after = read('after');
const modes = { idle: '閒置', cursor: '全選游標', single: '單層拖曳', all: '全選拖曳' };
const metrics = [
  'commitMs',
  'cursors',
  'positions',
  'sentKBs',
  'receivedKBs',
  'task',
  'script',
  'fps',
  'frameP95',
  'latencyP95',
  'longTasks',
  'packets',
  'peak',
  'startBytes',
  'endBytes',
  'syncBytes',
  'shell',
  'list',
  'glows',
  'lookups',
  'indices',
  'renders'
];
const lines = [
  '# 多人協作實測',
  '',
  '基準為 Git `' +
    before.base +
    '`，新版為目前工作區。兩版使用相同的 Production Build 設定、Playwright、本機 WebSocket 測試伺服器及 Chrome ' +
    before.chrome +
    '。',
  '',
  '執行 `bun run bench:collab --core` 可重測 600 層及 3,000 層雙人場景。需要本機 Git 基準、Chrome 或 Playwright Chromium，以及可用的 18924、18925 連接埠。',
  '',
  '每個情境先暖機一輪，再各量三輪，游標與拖曳每輪以 33 ms 為目標間隔送出 15 個真實瀏覽器滑鼠事件。實際時長與送達封包數另列於原始數據。拖曳用真實滑鼠按下和放開，並等候遠端 Pixi 預覽數量正確，每輪放開後復原。未模擬壅塞的拖曳量測須有至少五個不同的遠端繪製座標。四人場景由一人操作，量測其中一位觀看者。壅塞場景每五次移動以四次 96 KB 和一次 0 B 模擬 WebSocket bufferedAmount，不代表真實 WAN。',
  '',
  '表格顯示舊版 → 新版的三輪中位數。每輪 P95 採最近順位法。另見 [全部中位數與 P95](summary.json)、[舊版逐輪資料](before.json)、[新版逐輪資料](after.json)、[舊版畫布](before.png)、[新版畫布](after.png)。',
  ''
];
const summary = [];
function summarize(data, scene, mode) {
  const sample = data.rows.filter(r => r.n === scene.n && r.slow === scene.slow && r.users === scene.users && r.mode === mode);
  if (sample.length !== 3) throw Error('Incomplete benchmark');
  return Object.fromEntries(
    metrics.map(k => {
      const values = sample
        .map(r => r[k])
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
      return [k, { median: values[Math.floor(values.length / 2)] ?? null, p95: values.at(-1) ?? null }];
    })
  );
}
for (const scene of before.heaps) {
  for (const [mode, title] of Object.entries(modes)) {
    const name = scene.n + ' 層 ' + scene.users + ' 人' + (scene.slow ? ' 壅塞' : '') + ' ' + title;
    const old = summarize(before, scene, mode),
      now = summarize(after, scene, mode);
    const changePct = Object.fromEntries(metrics.map(k => [k, old[k].median && now[k].median !== null ? (now[k].median / old[k].median - 1) * 100 : null]));
    summary.push({ name, old, now, changePct });
  }
}
const fmt = n => (n == null ? '—' : String(+n.toFixed(2)));
function table(title, description, keys, labels, filter = () => true) {
  lines.push('## ' + title, '', description, '', '| 場景 | ' + labels.join(' | ') + ' |', '|---|' + '---:|'.repeat(keys.length));
  for (const row of summary.filter(filter)) {
    const cells = keys.map(k => (k === 'change' ? fmt(row.changePct.sentKBs) + '%' : fmt(row.old[k].median) + ' → ' + fmt(row.now[k].median)));
    lines.push('| ' + row.name + ' | ' + cells.join(' | ') + ' |');
  }
  lines.push('');
}
table(
  '600 層重點比較',
  '流量變化為新版相對舊版的差異。主執行緒為接收頁 CDP TaskDuration 增量除以實測時長。',
  ['sentKBs', 'change', 'peak', 'task', 'list', 'lookups'],
  ['傳送 KB/s', '流量變化', '峰值 B', '主執行緒 %', '清單渲染', '查找表重建'],
  r => r.name.startsWith('600 層 2 人 ') && !/壅塞|閒置/.test(r.name)
);
table(
  '封包成本',
  '以十進位 KB 計算 WebSocket 應用層資料，未計 TLS 或框架開銷。移動期只計 Awareness 和即時封包。開始與放開是兩個獨立區間的總量，另列放開時的 Yjs 同步資料。低頻心跳可能落在取樣窗內。',
  ['sentKBs', 'receivedKBs', 'packets', 'peak', 'startBytes', 'endBytes', 'syncBytes'],
  ['傳送 KB/s', '接收 KB/s', '封包數', '峰值 B', '開始 B', '結束 B', 'Yjs B']
);
table(
  '接收端負載與延遲',
  'FPS 為 requestAnimationFrame 頻率，實際 Pixi 繪製次數另計。延遲以同一主機時間軸，比對取樣窗中同序且大小相符的封包，從送出至接收端下一次 Pixi render 完成或獨立游標的位置更新，屬估計值，未含顯示器呈現。缺少配對記為 —。長任務使用 PerformanceObserver。',
  ['task', 'script', 'fps', 'frameP95', 'latencyP95', 'longTasks'],
  ['主執行緒 %', '腳本 %', 'FPS', '幀間隔 P95 ms', '延遲 P95 ms', '長任務']
);
table(
  '放開後同步與游標繪製',
  '同步時間從 Playwright 發出放開操作到確認接收端預覽結束且正式座標生效，包含測試工具等待及瀏覽器排程成本。獨立游標更新僅計新版，舊版游標由 Pixi 一起繪製。',
  ['commitMs', 'cursors', 'renders', 'positions'],
  ['同步 ms', '獨立游標更新', 'Pixi 繪製', '不同預覽座標']
);
table(
  '接收端工作次數',
  '計數器只注入量測用建置。命中索引按需建立，遠端頁面沒有主動點選，零次無法單獨證明命中測試正確，另有單元測試驗證跨格、點選和框選。',
  ['shell', 'list', 'glows', 'lookups', 'indices', 'renders'],
  ['編輯器', '清單', '遮罩分組', '查找表重建', '命中索引建立', 'Pixi 繪製']
);
lines.push(
  '## 記憶體與限制',
  '',
  '接收端強制 GC 後的 JS heap，單位為 MiB。依序為單選時、完成八次拖曳及復原後的全選狀態，以及額外三次訪客加入離開後。全選保留更多遮罩、Yjs 與快取，短時間取樣無法排除長期洩漏。',
  '',
  '| 場景 | 舊版 | 新版 |',
  '|---|---|---|'
);
before.heaps.forEach(({ n, users, slow, memory }) => {
  const match = after.heaps.find(row => row.n === n && row.users === users && row.slow === slow);
  const mb = arr => arr.map(v => fmt(v / 1048576)).join(' → ');
  lines.push('| ' + n + ' 層 ' + users + ' 人' + (slow ? ' 壅塞' : '') + ' | ' + mb(memory) + ' | ' + mb(match.memory) + ' |');
});
lines.push(
  '',
  '測試使用重複材質與固定長度 ID，並未量測所有美術資產或正式 Cloudflare 的網路與持久化延遲。起始座標、選取清單與正式提交仍隨選取量增加。房內有舊版用戶或舊伺服器時會回退至完整 Awareness。',
  ''
);
writeFileSync(dir + 'summary.json', JSON.stringify(summary, null, 2));
writeFileSync(dir + 'README.md', lines.join('\n'));
