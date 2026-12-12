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
const [group, ...args] = process.argv.slice(2);
if (group !== 'tools' && !Object.hasOwn(groups, group)) {
  console.error('Expected an E2E group: collab, transform, files, or tools.');
  process.exit(2);
}

const e2e = resolve(root, 'e2e');
const specs = readdirSync(e2e, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.e2e.ts'))
  .map(entry => relative(e2e, resolve(entry.parentPath, entry.name)).split(sep).join('/'))
  .filter(spec => group === 'tools' ? !assigned.includes(spec) : groups[group].includes(spec))
  .sort();

if (!specs.length) {
  console.log(`No Playwright specs in the ${group} group.`);
  process.exit(0);
}

const filters = specs.map(spec => `[/\\\\]e2e[/\\\\]${spec.split('/')
  .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[/\\\\]')}$`);
const playwrightManifest = require.resolve('playwright/package.json');
const playwright = resolve(dirname(playwrightManifest), require(playwrightManifest).bin.playwright);
const run = spawnSync(process.execPath, [playwright, 'test', ...args, ...filters], {
  cwd: root,
  stdio: 'inherit'
});
if (run.error) console.error(run.error.message);
process.exitCode = run.status ?? 1;
