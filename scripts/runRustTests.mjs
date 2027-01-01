import { execFileSync, execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CRATES = [
  'crates/wasm-ffi-common/Cargo.toml',
  'crates/auto-create-wasm/Cargo.toml',
  'crates/black-fill-wasm/Cargo.toml'
];

function findVcvars64() {
  if (process.platform !== 'win32') return null;
  const roots = [
    'C:\\Program Files\\Microsoft Visual Studio',
    'C:\\Program Files (x86)\\Microsoft Visual Studio'
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const year of ['2022', '2019']) {
      for (const edition of ['BuildTools', 'Community', 'Professional', 'Enterprise']) {
        const candidate = path.join(root, year, edition, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function hasLinkerOnPath() {
  if (process.platform !== 'win32') return true;
  const probe = spawnSync('where', ['link.exe'], { stdio: 'ignore' });
  return probe.status === 0;
}

function runCargoTests() {
  if (process.platform === 'win32' && !hasLinkerOnPath()) {
    const vcvars = findVcvars64();
    if (vcvars) {
      const cmd = `call "${vcvars}" >nul && ${CRATES.map(m => `cargo test --manifest-path ${m}`).join(' && ')}`;
      execSync(cmd, { stdio: 'inherit', shell: 'cmd.exe' });
      return;
    }
  }
  for (const manifest of CRATES) {
    execFileSync('cargo', ['test', '--manifest-path', manifest], { stdio: 'inherit' });
  }
}

runCargoTests();
