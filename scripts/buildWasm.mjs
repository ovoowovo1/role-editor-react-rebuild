import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function resolveArtifactPath(crateDir, wasmFileName) {
  const targetDir = process.env.CARGO_TARGET_DIR?.trim() || path.join(crateDir, 'target');
  return path.join(targetDir, 'wasm32-unknown-unknown', 'release', wasmFileName);
}

const TARGETS = {
  'auto-create': {
    manifest: 'crates/auto-create-wasm/Cargo.toml',
    cargoConfig: null,
    artifact: resolveArtifactPath('crates/auto-create-wasm', 'auto_create_wasm.wasm'),
    outDir: 'src/lib/conversion/auto-create-twrole/wasm',
    outFile: 'auto_create_wasm.wasm',
    hashInputs: ['crates/auto-create-wasm', 'crates/wasm-ffi-common']
  },
  'black-fill': {
    manifest: 'crates/black-fill-wasm/Cargo.toml',
    cargoConfig: 'crates/black-fill-wasm/.cargo/config.toml',
    artifact: resolveArtifactPath('crates/black-fill-wasm', 'black_fill_wasm.wasm'),
    outDir: 'src/lib/conversion/black-fill-v2/wasm',
    outFile: 'black_fill_wasm.wasm',
    hashInputs: ['crates/black-fill-wasm', 'crates/wasm-ffi-common']
  }
};

function collectInputFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'target') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectInputFiles(full, out);
    } else if (entry.name.endsWith('.rs') || entry.name === 'Cargo.toml' || entry.name === 'Cargo.lock' || entry.name === 'config.toml') {
      out.push(full);
    }
  }
}

function computeSourceHash(inputDirs) {
  const files = [];
  for (const dir of inputDirs) collectInputFiles(dir, files);
  const normalized = files.map(f => ({
    abs: f,
    rel: path.relative(process.cwd(), f).replace(/\\/g, '/')
  }));
  normalized.sort((a, b) => a.rel.localeCompare(b.rel));

  const hash = createHash('sha256');
  for (const { abs, rel } of normalized) {
    // Normalize CRLF -> LF so source hashes are identical on Windows, macOS, and Linux.
    const text = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    hash.update(`${rel}\n${Buffer.byteLength(text, 'utf8')}\n`);
    hash.update(text, 'utf8');
    hash.update('\n');
  }
  return hash.digest('hex');
}

function buildTarget(key) {
  const spec = TARGETS[key];
  if (!spec) {
    throw new Error(`Unknown WASM target "${key}". Expected one of: ${Object.keys(TARGETS).join(', ')}`);
  }
  const args = ['build', '--locked', '--manifest-path', spec.manifest];
  if (spec.cargoConfig) args.push('--config', spec.cargoConfig);
  args.push('--target', 'wasm32-unknown-unknown', '--release');

  execFileSync('cargo', args, { stdio: 'inherit' });

  fs.mkdirSync(spec.outDir, { recursive: true });
  const destWasm = path.join(spec.outDir, spec.outFile);
  fs.copyFileSync(spec.artifact, destWasm);
  // Keep file mode 0644 across Linux/macOS so Cargo's 0755 output does not cause git mode diffs.
  try {
    fs.chmodSync(destWasm, 0o644);
  } catch {
    // Windows filesystems ignore POSIX execute bits.
  }

  const digest = computeSourceHash(spec.hashInputs);
  const stampPath = path.join(spec.outDir, 'wasm.source.sha256');
  fs.writeFileSync(stampPath, `${digest}  ${spec.outFile}\n`, 'utf8');
}

const onlyIdx = process.argv.indexOf('--only');
const keys = onlyIdx >= 0 && process.argv[onlyIdx + 1] ? [process.argv[onlyIdx + 1]] : Object.keys(TARGETS);
for (const key of keys) {
  buildTarget(key);
}
