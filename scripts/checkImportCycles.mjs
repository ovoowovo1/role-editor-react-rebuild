import fs from 'node:fs';
import path from 'node:path';

const roots = ['src', 'worker/src', 'renderer'];
const files = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) files.push(full);
  }
}

for (const root of roots) walk(root);

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

const adj = new Map();
for (const file of files) {
  const src = stripComments(fs.readFileSync(file, 'utf8'));
  const deps = [];
  for (const match of src.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?:[^;'"`]*?\s+from\s+)?['"`]([^'"`]+)['"`]/g)) {
    const spec = match[1];
    if (!spec.startsWith('.')) continue;
    const cleaned = spec.replace(/\.js$/, '');
    const base = path.resolve(path.dirname(file), cleaned);
    const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
    const hit = candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
    if (hit) deps.push(path.relative(process.cwd(), hit).replace(/\\/g, '/'));
  }
  adj.set(path.relative(process.cwd(), file).replace(/\\/g, '/'), deps);
}

const visited = new Set();
const stack = [];
const inStack = new Set();
const cycles = [];

function dfs(node) {
  visited.add(node);
  inStack.add(node);
  stack.push(node);
  for (const next of adj.get(node) || []) {
    if (!visited.has(next)) dfs(next);
    else if (inStack.has(next)) {
      const idx = stack.indexOf(next);
      cycles.push(stack.slice(idx).concat(next));
    }
  }
  stack.pop();
  inStack.delete(node);
}

for (const node of adj.keys()) {
  if (!visited.has(node)) dfs(node);
}

if (cycles.length > 0) {
  console.error(`[import-cycles] Found ${cycles.length} static import cycle(s):`);
  for (const [index, cycle] of cycles.entries()) {
    console.error(`  ${index + 1}. ${cycle.join(' -> ')}`);
  }
  process.exit(1);
}

console.log(`[import-cycles] OK (${adj.size} modules checked, 0 cycles)`);
