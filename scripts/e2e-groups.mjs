import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
// Reuse the exact spec paths Nx excludes from sibling targets.
const { namedInputs } = require('../nx.json');
function specPaths(inputs) {
  return inputs.filter(input => input.endsWith('.e2e.ts'))
    .map(input => input.replace('!{workspaceRoot}/e2e/', ''));
}
const groups = {
  collab: specPaths(namedInputs.excludeCollab),
  transform: specPaths(namedInputs.excludeTransformSpecs),
  files: specPaths(namedInputs.excludeFilesSpecs)
};
const assigned = Object.values(groups).flat();
const known = [...assigned, ...specPaths(namedInputs.excludeToolSpecs)];
if (new Set(known).size !== known.length) throw new Error('Duplicate E2E spec in nx.json');
const [groupArg, ...args] = process.argv.slice(2);
const requested = (groupArg ?? '')
  .split(',')
  .map((item) => item.trim().replace(/^e2e-/, ''))
  .filter(Boolean);
if (!requested.length || requested.some((g) => g !== 'tools' && !Object.hasOwn(groups, g))) {
  console.error('Expected one or more E2E groups (comma-separated): collab, transform, files, or tools.');
  process.exit(2);
}

const e2e = resolve(root, 'e2e');
const allSpecs = readdirSync(e2e, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.e2e.ts'))
  .map(entry => relative(e2e, resolve(entry.parentPath, entry.name)).split(sep).join('/'));
const specSet = new Set();
for (const group of requested) {
  for (const spec of allSpecs) {
    if (group === 'tools' ? !assigned.includes(spec) : groups[group].includes(spec)) {
      specSet.add(spec);
    }
  }
}
const specs = Array.from(specSet).sort();

if (!specs.length) {
  console.log(`No Playwright specs in the ${requested.join(', ')} group(s).`);
  process.exit(0);
}

const filters = specs.map(spec => `[/\\\\]e2e[/\\\\]${spec.split('/')
  .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[/\\\\]')}$`);
const playwrightManifest = require.resolve('playwright/package.json');
const playwright = resolve(dirname(playwrightManifest), require(playwrightManifest).bin.playwright);

// Playwright's built-in --shard splits by file; when a single huge spec file (like
// editorCollab.e2e.ts with 110 tests) is sharded, split its individual tests
// deterministically round-robin via --test-list so every shard gets real work.
const shardArgIndex = args.findIndex((arg) => /^--shard=\d+\/\d+$/.test(arg));
let tempTestListPath = null;
let finalArgs = args;
if (specs.length === 1 && shardArgIndex >= 0) {
  const [, rawIndex, rawTotal] = /^--shard=(\d+)\/(\d+)$/.exec(args[shardArgIndex]);
  const shardIndex = Number(rawIndex);
  const shardTotal = Number(rawTotal);
  if (shardTotal > 1 && shardIndex >= 1 && shardIndex <= shardTotal) {
    const restArgs = args.filter((_, idx) => idx !== shardArgIndex && _ !== '--list');
    const listRun = spawnSync(
      process.execPath,
      [playwright, 'test', '--list', '--reporter=line', ...restArgs, ...filters],
      { cwd: root, encoding: 'utf8' }
    );
    if (listRun.status !== 0) {
      if (listRun.stdout) process.stdout.write(listRun.stdout);
      if (listRun.stderr) process.stderr.write(listRun.stderr);
      process.exit(listRun.status ?? 1);
    }
    const entries = (listRun.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => /^\s*\[[^\]]+\]\s*[›>]\s*(.+)$/.exec(line))
      .filter(Boolean)
      .map((match) => match[1].trim());
    const shardEntries = entries.filter((_, idx) => idx % shardTotal === shardIndex - 1);
    if (args.includes('--list')) {
      console.log(`Listing tests (shard ${shardIndex}/${shardTotal}):`);
      for (const entry of shardEntries) console.log(`  ${entry}`);
      console.log(`Total: ${shardEntries.length} tests in ${shardEntries.length ? 1 : 0} file`);
      process.exit(0);
    }
    tempTestListPath = join(tmpdir(), `pw-shard-${process.pid}-${shardIndex}-${shardTotal}.txt`);
    const listContent = shardEntries.map((entry) => {
      // Playwright --test-list matches "<file> › <title>" (strip ":line:col").
      return entry.replace(/:\d+:\d+\s*([›>])/, ' $1');
    }).join('\n');
    writeFileSync(tempTestListPath, listContent, 'utf8');
    finalArgs = [...restArgs, `--test-list=${tempTestListPath}`];
  }
}

try {
  const run = spawnSync(process.execPath, [playwright, 'test', ...finalArgs, ...filters], {
    cwd: root,
    stdio: 'inherit'
  });
  if (run.error) console.error(run.error.message);
  process.exitCode = run.status ?? 1;
} finally {
  if (tempTestListPath) rmSync(tempTestListPath, { force: true });
}
