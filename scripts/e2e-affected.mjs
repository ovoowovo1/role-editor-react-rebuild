import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const targets = ['e2e-collab', 'e2e-transform', 'e2e-files', 'e2e-tools'];
const { values } = parseArgs({
  options: {
    base: { type: 'string', default: 'origin/main' },
    explain: { type: 'boolean' },
    'github-plan': { type: 'boolean' }
  }
});

function runPackageCli(name, args, capture = false) {
  const manifest = require.resolve(`${name}/package.json`);
  const cli = resolve(dirname(manifest), require(manifest).bin[name]);
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    env: { ...process.env, NX_DAEMON: 'false', NX_ISOLATE_PLUGINS: 'false' },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout;
}

const gitBase = spawnSync('git', ['rev-parse', '--verify', '--end-of-options', `${values.base}^{commit}`], {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe']
});
let mode;
let selected = [];
if (gitBase.status !== 0) {
  console.log(`Cannot resolve Git base ${JSON.stringify(values.base)}. Full E2E suite selected.`);
  mode = 'full';
} else {
  const base = gitBase.stdout.trim();
  const affected = ['affected', '-t', ...targets, `--base=${base}`, '--parallel=1', '--outputStyle=static'];
  // Local runs only need one project graph. CI plans first to skip browser installation.
  if (!values.explain && !values['github-plan']) {
    runPackageCli('nx', affected);
    process.exit(0);
  }
  const report = JSON.parse(runPackageCli('nx', [...affected, '--explain=stdout'], true));
  if (!Array.isArray(report.touched) || !report.affected) throw new Error('Invalid Nx affected report.');
  selected = targets.filter(target => report.touched.includes(`role-editor:${target}`));
  mode = selected.length ? 'affected' : 'none';
  if (!selected.length) console.log('No E2E groups are affected.');
  for (const target of selected) {
    const reasons = report.affected[`role-editor:${target}`] ?? [];
    const files = [...new Set(reasons.map(reason => reason.file).filter(Boolean))];
    const summary = files.length ? files.slice(0, 5).join(', ') : reasons.map(reason => reason.kind).join(', ');
    console.log(`${target}${summary ? ` ← ${summary}` : ''}${files.length > 5 ? ` (+${files.length - 5} more)` : ''}`);
  }
}

if (values['github-plan']) {
  if (!process.env.GITHUB_OUTPUT) throw new Error('--github-plan requires GITHUB_OUTPUT.');
  appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\ntargets=${selected.join(',')}\n`);
} else if (!values.explain && mode === 'full') {
  runPackageCli('playwright', ['test']);
}
