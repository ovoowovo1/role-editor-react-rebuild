import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { parseRoleBytes } from '../src/lib/serialization/roleSerializationImport';
import { decodePngFile } from '../src/test/blackFillAudit';
import { fillCases } from '../src/test/blackFillFixtures';
import { backdrop, backdropPixels } from '../src/lib/conversion/black-fill-v2/backdrop';
import { contourFit } from '../src/lib/conversion/black-fill-v2/contourFit';
import { optimizeLayout } from '../src/lib/conversion/black-fill-v2/layoutOptimizer';
import { materials } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { stamp } from '../src/lib/conversion/black-fill-v2/occlusionPlanner';
import { validator } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import { analyzeShape } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import type { FillRequest, Pose } from '../src/lib/conversion/black-fill-v2/types';
import { ensureBlackFillWasm, setBlackFillWasmEnabled } from '../src/lib/conversion/black-fill-v2/wasmKernel';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const baseContrastPart = parts.find(p => p.code === 'skydow_deco_302');
const tick = () => undefined;

function getUnderlay(caseId: string) {
  if (caseId === 'hat') {
    return parseRoleBytes(fs.readFileSync('reports/black-fill-visuals/V5/Skydow-hat-V5.twrole')).role.decorations.slice(25);
  }
  if (caseId === 'contrast' && baseContrastPart) {
    return [
      {
        id: 'base',
        assetId: baseContrastPart.id,
        code: baseContrastPart.code,
        name: 'base',
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        visible: true,
        opacity: 1
      }
    ];
  }
  return [];
}

async function runMicroBench() {
  await ensureBlackFillWasm();
  const caseId = 'hat';
  const request: FillRequest = {
    draft: fillCases[caseId],
    parts,
    atlas,
    underlay: getUnderlay(caseId),
    options: { blackThreshold: 32, targetCoverage: 0.99, preferredLayerCount: 40, maxLayerCount: 40, positionRange: 60 }
  };
  const shape = analyzeShape(request.draft, 60)!;
  shape.contrast = await backdrop(request, shape.grid, tick);
  shape.backdropRgba = await backdropPixels(request, shape.grid, tick);
  const pool = await materials(request, tick);
  const saved = JSON.parse(fs.readFileSync('reports/v55-strict40/v55-hat-90.json', 'utf-8'));
  const byCode = new Map(pool.map(m => [m.part.code, m]));
  const stack: Pose[] = [];
  for (let i = saved.best.decorations.length - 1; i >= 0; i--) {
    const d = saved.best.decorations[i];
    const m = byCode.get(d.code);
    if (m) {
      const rad = (d.rotation * Math.PI) / 180;
      stack.push({
        m,
        x: d.x,
        y: d.y,
        sx: d.scaleX,
        sy: d.scaleY,
        deg: d.rotation,
        cos: Math.cos(rad),
        sin: Math.sin(rad)
      });
    }
  }

  // Warmup both
  setBlackFillWasmEnabled(false);
  const valTs = await validator(shape, request, tick);
  await valTs(stack);
  setBlackFillWasmEnabled(true);
  const valWasm = await validator(shape, request, tick);
  await valWasm(stack);

  // 1. validator (20x)
  setBlackFillWasmEnabled(false);
  let t0 = performance.now();
  for (let i = 0; i < 20; i++) await valTs(stack);
  const tsValMs = (performance.now() - t0) / 20;

  setBlackFillWasmEnabled(true);
  t0 = performance.now();
  for (let i = 0; i < 20; i++) await valWasm(stack);
  const wasmValMs = (performance.now() - t0) / 20;

  // 2. stamp (500x)
  setBlackFillWasmEnabled(false);
  t0 = performance.now();
  for (let i = 0; i < 500; i++) stamp(stack[i % stack.length], shape, 32);
  const tsStampMs = (performance.now() - t0) / 500;

  setBlackFillWasmEnabled(true);
  t0 = performance.now();
  for (let i = 0; i < 500; i++) stamp(stack[i % stack.length], shape, 32);
  const wasmStampMs = (performance.now() - t0) / 500;

  // 3. optimizeLayout (1 sweep on 10 layers)
  const sub = stack.slice(0, 10);
  setBlackFillWasmEnabled(false);
  t0 = performance.now();
  await optimizeLayout(sub, shape, 32, tick, async () => undefined, 1, 65);
  const tsOptMs = performance.now() - t0;

  setBlackFillWasmEnabled(true);
  t0 = performance.now();
  await optimizeLayout(sub, shape, 32, tick, async () => undefined, 1, 65);
  const wasmOptMs = performance.now() - t0;

  // 4. contourFit (1 sweep on 10 layers)
  setBlackFillWasmEnabled(false);
  t0 = performance.now();
  await contourFit(sub, shape, 32, tick, async () => undefined, 1, 16);
  const tsConMs = performance.now() - t0;

  setBlackFillWasmEnabled(true);
  t0 = performance.now();
  await contourFit(sub, shape, 32, tick, async () => undefined, 1, 16);
  const wasmConMs = performance.now() - t0;

  const micro = {
    validator: { tsMs: tsValMs, wasmMs: wasmValMs, speedup: tsValMs / wasmValMs },
    stamp: { tsMs: tsStampMs, wasmMs: wasmStampMs, speedup: tsStampMs / wasmStampMs },
    optimizeLayout: { tsMs: tsOptMs, wasmMs: wasmOptMs, speedup: tsOptMs / wasmOptMs },
    contourFit: { tsMs: tsConMs, wasmMs: wasmConMs, speedup: tsConMs / wasmConMs }
  };
  console.log('[MICRO BENCH (hat, 40 layers)]');
  for (const [k, v] of Object.entries(micro)) {
    console.log(`  ${k.padEnd(16)} TS=${v.tsMs.toFixed(2)}ms  WASM=${v.wasmMs.toFixed(2)}ms  speedup=${v.speedup.toFixed(2)}x`);
  }
  return micro;
}

async function runCase90s(caseId: string, useWasm: boolean, seconds: number) {
  setBlackFillWasmEnabled(useWasm);
  if (useWasm) await ensureBlackFillWasm();
  const request: FillRequest = {
    draft: fillCases[caseId],
    parts,
    atlas,
    underlay: getUnderlay(caseId),
    options: { blackThreshold: 32, targetCoverage: 0.99, preferredLayerCount: 40, maxLayerCount: 40, positionRange: 60 }
  };
  const start = performance.now();
  let lastLayouts = 0;
  let lastPass = 0;
  const res = await solveBlackFill(request, {
    stop: () => performance.now() - start >= seconds * 1000,
    onProgress: p => {
      lastLayouts = p.layouts;
      lastPass = p.pass;
    }
  });
  return {
    caseId,
    engine: useWasm ? 'wasm' : 'ts',
    elapsedSec: (performance.now() - start) / 1000,
    layouts: lastLayouts,
    passes: lastPass,
    layers: res?.decorations.length ?? 0,
    covPct: Number(((res?.coveredRatio ?? 0) * 100).toFixed(2)),
    leak: res?.leakSamples ?? 0,
    vis: res?.visibleColorSamples ?? 0,
    exp: res?.exposedSamples ?? 0,
    lineLength: Number((res?.lineLength ?? 0).toFixed(2)),
    spill: res?.spillSamples ?? 0
  };
}

async function main() {
  const mode = process.argv[2] ?? 'micro';
  const micro = await runMicroBench();
  fs.mkdirSync('reports/v55-wasm', { recursive: true });
  fs.writeFileSync('reports/v55-wasm/micro.json', JSON.stringify(micro, null, 2));

  if (mode === 'full') {
    const cases = ['hat', 'egg', 'irregular', 'ribbon', 'concave', 'contrast'];
    const seconds = Number(process.argv[3] ?? 90);
    const rows = [];
    for (const c of cases) {
      const tsRow = await runCase90s(c, false, seconds);
      const wasmRow = await runCase90s(c, true, seconds);
      const throughputGain = wasmRow.layouts / Math.max(1, tsRow.layouts);
      console.log(`[${c}] TS:   layouts=${tsRow.layouts} L=${tsRow.layers} cov=${tsRow.covPct}% vis=${tsRow.vis} exp=${tsRow.exp} ln=${tsRow.lineLength}`);
      console.log(
        `[${c}] WASM: layouts=${wasmRow.layouts} (${throughputGain.toFixed(2)}x) L=${wasmRow.layers} cov=${wasmRow.covPct}% vis=${wasmRow.vis} exp=${wasmRow.exp} ln=${wasmRow.lineLength}`
      );
      rows.push({ caseId: c, ts: tsRow, wasm: wasmRow, throughputSpeedup: throughputGain });
    }
    fs.writeFileSync('reports/v55-wasm/bench90.json', JSON.stringify(rows, null, 2));
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
