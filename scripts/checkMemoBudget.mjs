import fs from 'node:fs';
import path from 'node:path';

const MAX_MEMO_CALLS = 90;
const rows = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      const src = fs.readFileSync(full, 'utf8');
      const memos = (src.match(/\buseMemo\s*(?:<[^>]*>)?\s*\(/g) || []).length;
      const callbacks = (src.match(/\buseCallback\s*(?:<[^>]*>)?\s*\(/g) || []).length;
      if (memos + callbacks > 0) {
        rows.push({ file: full.replace(/\\/g, '/'), memos, callbacks, total: memos + callbacks });
      }
    }
  }
}

walk('src');
rows.sort((a, b) => b.total - a.total);
const totalMemos = rows.reduce((sum, r) => sum + r.memos, 0);
const totalCallbacks = rows.reduce((sum, r) => sum + r.callbacks, 0);
const total = totalMemos + totalCallbacks;

if (total > MAX_MEMO_CALLS) {
  console.error(`[memo-budget] Exceeded budget: ${total} useMemo/useCallback calls (budget: ${MAX_MEMO_CALLS}). Top files:`);
  for (const row of rows.slice(0, 10)) {
    console.error(`  ${String(row.total).padStart(3)} (useMemo:${row.memos}, useCallback:${row.callbacks}) ${row.file}`);
  }
  process.exit(1);
}

console.log(`[memo-budget] OK (${total}/${MAX_MEMO_CALLS} calls: ${totalMemos} useMemo, ${totalCallbacks} useCallback across ${rows.length} files)`);
