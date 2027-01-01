import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
// Reuse the exact spec paths Nx excludes from sibling targets.
const { namedInputs } = require('../nx.json');
function specPaths(inputs) {
  return inputs.filter(input => input.endsWith('.e2e.ts')).map(input => input.replace('!{workspaceRoot}/e2e/', ''));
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
  .map(item => item.trim().replace(/^e2e-/, ''))
  .filter(Boolean);
if (!requested.length || requested.some(g => g !== 'tools' && !Object.hasOwn(groups, g))) {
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

const filters = specs.map(
  spec =>
    `[/\\\\]e2e[/\\\\]${spec
      .split('/')
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[/\\\\]')}$`
);
const playwrightManifest = require.resolve('playwright/package.json');
const playwright = resolve(dirname(playwrightManifest), require(playwrightManifest).bin.playwright);

const run = spawnSync(process.execPath, [playwright, 'test', ...args, ...filters], {
  cwd: root,
  stdio: 'inherit'
});
if (run.error) console.error(run.error.message);
process.exitCode = run.status ?? 1;
