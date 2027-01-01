import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { decodePngFile } from '../src/test/blackFillAudit';
import { outline } from '../src/test/blackFillFixtures';
import { composite, place } from '../src/lib/conversion/black-fill-v2/compositor';
import { describe } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { analyzeShape, makeGrid } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { solveWhiteFill } from '../src/lib/conversion/black-fill-v2/whiteFill';
import { ensureBlackFillWasm } from '../src/lib/conversion/black-fill-v2/wasmKernel';
import { createDeadlineSnapshots } from './whiteFillBenchSnapshots';
import type { BlackFillV2Result, FillRequest, Pose } from '../src/lib/conversion/black-fill-v2/types';

interface Snapshot {
  targetSec: number;
  elapsedMs: number;
  layouts: number;
  layers: number;
  coveredRatio: number;
  leakRatio: number;
  lineLength: number;
  spillSamples: number;
}

interface CaseRecord {
  key: string;
  shape: string;
  camp: 'third' | 'royal';
  concentrateCyan: boolean;
  cap: number;
  durationSec: number;
  snapshots: Snapshot[];
  final: {
    layers: number;
    coveredRatio: number;
    leakRatio: number;
    lineLength: number;
    spillSamples: number;
    layouts: number;
    elapsedMs: number;
    decorations?: BlackFillV2Result['decorations'];
  } | null;
}

interface BenchReport {
  label: string;
  timestamp: string;
  cases: CaseRecord[];
  wasmBench?: {
    tsMsPerCall: number;
    wasmMsPerCall: number;
    speedup: number;
    iterations: number;
  };
}

const isBaseline = process.argv.includes('--baseline');
const REPORTS_DIR = path.resolve('reports');
const BASELINE_PATH = path.join(REPORTS_DIR, 'white-fill-baseline.json');
const AFTER_PATH = path.join(REPORTS_DIR, 'white-fill-bench.json');
const COMPARE_PNG_PATH = path.join(REPORTS_DIR, 'white-fill-compare.png');

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const box = (x: number, y: number) =>
  outline([
    [-x, -y],
    [x, -y],
    [x, y],
    [-x, y]
  ]);

const SCREENSHOT_TARGET = outline([
  [-12, -2.5],
  [-10, -8.7],
  [-5.8, -15.7],
  [1.7, -18.7],
  [8.2, -7.3],
  [12.5, -0.3],
  [2.5, 18.8],
  [-1.5, 17.1],
  [-6.9, 13.8],
  [-11.5, 7.9],
  [-11.9, 2]
]);
const SCREENSHOT_DUMP = outline(
  [
    [8.25, -6.7],
    [7.8, 7.4],
    [12.2, -0.3]
  ],
  'd'
);

const SHAPES = {
  screenshotD: { target: SCREENSHOT_TARGET, dump: SCREENSHOT_DUMP },
  rectangle: { target: box(16, 12), dump: box(2, 2) },
  narrow: { target: box(6, 18), dump: box(2, 2) },
  curve: {
    target: outline(Array.from({ length: 48 }, (_, i) => [18 * Math.cos((i * Math.PI) / 24), 18 * Math.sin((i * Math.PI) / 24)])),
    dump: box(2, 2)
  },
  corner: {
    target: outline([
      [-20, 16],
      [0, -20],
      [20, 16]
    ]),
    dump: box(2, 2)
  },
  large: { target: box(32, 32), dump: box(2, 2) }
} as const;

type ShapeName = keyof typeof SHAPES;

const THIRD_PARTS = filterPartOptionsByCamp('deco', 'third');
const ROYAL_PARTS = filterPartOptionsByCamp('deco', 'royal');

interface BenchCaseDef {
  shape: ShapeName;
  camp: 'third' | 'royal';
  concentrateCyan: boolean;
  cap: number;
  durationSec: number;
  snapshotSecs: number[];
  saveDecorations?: boolean;
}

const CASES: BenchCaseDef[] = [
  // User screenshot D-shape + off-center tiny orange triangle
  {
    shape: 'screenshotD',
    camp: 'third',
    concentrateCyan: true,
    cap: 100,
    durationSec: 3,
    snapshotSecs: [1, 3],
    saveDecorations: true
  },
  {
    shape: 'screenshotD',
    camp: 'third',
    concentrateCyan: true,
    cap: 200,
    durationSec: 10,
    snapshotSecs: [1, 3, 10],
    saveDecorations: true
  },
  {
    shape: 'screenshotD',
    camp: 'third',
    concentrateCyan: true,
    cap: 300,
    durationSec: 10,
    snapshotSecs: [1, 3, 10],
    saveDecorations: true
  },
  { shape: 'screenshotD', camp: 'third', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  {
    shape: 'screenshotD',
    camp: 'third',
    concentrateCyan: false,
    cap: 200,
    durationSec: 3,
    snapshotSecs: [1, 3],
    saveDecorations: true
  },
  {
    shape: 'screenshotD',
    camp: 'royal',
    concentrateCyan: false,
    cap: 300,
    durationSec: 10,
    snapshotSecs: [1, 3, 10],
    saveDecorations: true
  },
  // Standard 5 shapes - Third (concentrateCyan: true)
  { shape: 'rectangle', camp: 'third', concentrateCyan: true, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  {
    shape: 'rectangle',
    camp: 'third',
    concentrateCyan: true,
    cap: 200,
    durationSec: 3,
    snapshotSecs: [1, 3],
    saveDecorations: true
  },
  { shape: 'narrow', camp: 'third', concentrateCyan: true, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'narrow', camp: 'third', concentrateCyan: true, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'curve', camp: 'third', concentrateCyan: true, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  {
    shape: 'curve',
    camp: 'third',
    concentrateCyan: true,
    cap: 200,
    durationSec: 3,
    snapshotSecs: [1, 3],
    saveDecorations: true
  },
  { shape: 'corner', camp: 'third', concentrateCyan: true, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  {
    shape: 'corner',
    camp: 'third',
    concentrateCyan: true,
    cap: 200,
    durationSec: 3,
    snapshotSecs: [1, 3],
    saveDecorations: true
  },
  { shape: 'large', camp: 'third', concentrateCyan: true, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'large', camp: 'third', concentrateCyan: true, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  // Standard 5 shapes - Third (concentrateCyan: false)
  { shape: 'rectangle', camp: 'third', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'rectangle', camp: 'third', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'rectangle', camp: 'third', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'narrow', camp: 'third', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'narrow', camp: 'third', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'narrow', camp: 'third', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'curve', camp: 'third', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'curve', camp: 'third', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'curve', camp: 'third', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'corner', camp: 'third', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'corner', camp: 'third', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'corner', camp: 'third', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'large', camp: 'third', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'large', camp: 'third', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'large', camp: 'third', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  // Standard 5 shapes - Royal
  { shape: 'rectangle', camp: 'royal', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  {
    shape: 'rectangle',
    camp: 'royal',
    concentrateCyan: false,
    cap: 200,
    durationSec: 3,
    snapshotSecs: [1, 3],
    saveDecorations: true
  },
  { shape: 'rectangle', camp: 'royal', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'narrow', camp: 'royal', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'narrow', camp: 'royal', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'narrow', camp: 'royal', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'curve', camp: 'royal', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  {
    shape: 'curve',
    camp: 'royal',
    concentrateCyan: false,
    cap: 200,
    durationSec: 3,
    snapshotSecs: [1, 3],
    saveDecorations: true
  },
  { shape: 'curve', camp: 'royal', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'corner', camp: 'royal', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'corner', camp: 'royal', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'corner', camp: 'royal', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'large', camp: 'royal', concentrateCyan: false, cap: 100, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'large', camp: 'royal', concentrateCyan: false, cap: 200, durationSec: 3, snapshotSecs: [1, 3] },
  { shape: 'large', camp: 'royal', concentrateCyan: false, cap: 500, durationSec: 3, snapshotSecs: [1, 3] }
];

function caseKey(c: Pick<BenchCaseDef, 'shape' | 'camp' | 'concentrateCyan' | 'cap'>) {
  return `${c.shape}|${c.camp}|cyan=${c.concentrateCyan ? 1 : 0}|cap=${c.cap}`;
}

function pct(v: number) {
  return `${(v * 100).toFixed(2)}%`;
}

async function runCase(def: BenchCaseDef): Promise<CaseRecord> {
  const { target, dump } = SHAPES[def.shape];
  const parts = def.camp === 'third' ? THIRD_PARTS : ROYAL_PARTS;
  const req: FillRequest = {
    whiteCamp: def.camp,
    parts,
    atlas,
    mode: 'search',
    draft: { target, dump, activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: def.cap,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99,
      concentrateCyan: def.concentrateCyan
    }
  };
  const limitMs = def.durationSec * 1000;
  const start = performance.now();
  const tracker = createDeadlineSnapshots<BlackFillV2Result>(def.snapshotSecs);
  let lastBest: BlackFillV2Result | null = null;
  let lastLayouts = 0;

  const result = await solveWhiteFill(req, {
    stop: () => performance.now() - start >= limitMs,
    onProgress: p => {
      lastLayouts = p.layouts;
      if (p.best) lastBest = p.best;
      tracker.observe(p.elapsedMs, p.layouts, p.best);
    }
  });
  const totalMs = Math.round(performance.now() - start);
  if (result) lastBest = result;
  tracker.finish(limitMs);
  const snapshots: Snapshot[] = tracker.snapshots.map(({ targetSec, elapsedMs, layouts, best }) => ({
    targetSec,
    elapsedMs: Math.round(elapsedMs),
    layouts,
    layers: best.decorations.length,
    coveredRatio: best.coveredRatio,
    leakRatio: best.leakRatio,
    lineLength: best.lineLength ?? 0,
    spillSamples: best.spillSamples
  }));

  const key = caseKey(def);
  if (lastBest) {
    process.stdout.write(
      `[${isBaseline ? 'BEFORE' : 'AFTER'}] ${key.padEnd(42)} layers=${String(lastBest.decorations.length).padStart(3)} cov=${pct(lastBest.coveredRatio).padStart(7)} leak=${pct(lastBest.leakRatio).padStart(6)} seam=${(lastBest.lineLength ?? 0).toFixed(2).padStart(5)} spill=${lastBest.spillSamples} layouts=${lastLayouts} ${totalMs}ms\n`
    );
  } else {
    process.stdout.write(`[${isBaseline ? 'BEFORE' : 'AFTER'}] ${key.padEnd(42)} NO RESULT (${totalMs}ms)\n`);
  }

  return {
    key,
    shape: def.shape,
    camp: def.camp,
    concentrateCyan: def.concentrateCyan,
    cap: def.cap,
    durationSec: def.durationSec,
    snapshots,
    final: lastBest
      ? {
          layers: lastBest.decorations.length,
          coveredRatio: lastBest.coveredRatio,
          leakRatio: lastBest.leakRatio,
          lineLength: lastBest.lineLength ?? 0,
          spillSamples: lastBest.spillSamples,
          layouts: lastLayouts,
          elapsedMs: totalMs,
          ...(def.saveDecorations ? { decorations: lastBest.decorations } : {})
        }
      : null
  };
}

async function runWasmMicroBench(sampleDecos: BlackFillV2Result['decorations']) {
  const wasm = await ensureBlackFillWasm();
  if (!wasm || typeof (wasm as unknown as { validateWhiteStack?: unknown }).validateWhiteStack !== 'function') {
    return undefined;
  }
  const whiteMod = (await import('../src/lib/conversion/black-fill-v2/whiteFill')) as unknown as {
    verifyWhiteTs?: (stack: Pose[], grid: ReturnType<typeof makeGrid>, threshold: number, concentrateCyan: boolean) => unknown;
  };
  if (typeof whiteMod.verifyWhiteTs !== 'function') return undefined;

  const part = THIRD_PARTS.find(p => p.code === 'third_deco_45')!;
  const req: FillRequest = {
    whiteCamp: 'third',
    parts: THIRD_PARTS,
    atlas,
    draft: { target: SCREENSHOT_TARGET, dump: SCREENSHOT_DUMP, activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: 200,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99
    }
  };
  const m = describe(part, req, 0)!;
  const shape = analyzeShape(req.draft, 60)!;
  const grid = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const stack: Pose[] = sampleDecos
    .slice()
    .reverse()
    .map(d => place(m, { x: d.x, y: d.y }, d.scaleX, d.scaleY, (d.rotation * Math.PI) / 180, { x: 0, y: 0 }));
  const iterations = 20;
  const mask = new Uint8Array(grid.zone.length);
  const cells = new Uint8Array(grid.zone.length);
  const validateWasm = (
    wasm as unknown as {
      validateWhiteStack: (s: Pose[], g: typeof grid, t: number, c: boolean, mk: Uint8Array, cl: Uint8Array) => unknown;
    }
  ).validateWhiteStack.bind(wasm);

  // Warmup
  whiteMod.verifyWhiteTs(stack, grid, 16, true);
  validateWasm(stack, grid, 16, true, mask, cells);

  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) whiteMod.verifyWhiteTs(stack, grid, 16, true);
  const tsMs = (performance.now() - t0) / iterations;

  const t1 = performance.now();
  for (let i = 0; i < iterations; i++) validateWasm(stack, grid, 16, true, mask, cells);
  const wasmMs = (performance.now() - t1) / iterations;

  return {
    tsMsPerCall: Number(tsMs.toFixed(2)),
    wasmMsPerCall: Number(wasmMs.toFixed(2)),
    speedup: Number((tsMs / Math.max(0.001, wasmMs)).toFixed(2)),
    iterations
  };
}

async function renderComparisonPng(before: BenchReport, after: BenchReport) {
  const { default: sharp } = await import('sharp');
  const panels: Array<{
    shape: ShapeName;
    camp: 'third' | 'royal';
    concentrateCyan: boolean;
    cap: number;
    title: string;
  }> = [
    {
      shape: 'screenshotD',
      camp: 'third',
      concentrateCyan: true,
      cap: 300,
      title: 'screenshotD (third, cyan=ON, cap=300)'
    },
    { shape: 'screenshotD', camp: 'royal', concentrateCyan: false, cap: 300, title: 'screenshotD (royal, cap=300)' },
    {
      shape: 'screenshotD',
      camp: 'third',
      concentrateCyan: true,
      cap: 200,
      title: 'screenshotD (third, cyan=ON, cap=200)'
    },
    {
      shape: 'screenshotD',
      camp: 'third',
      concentrateCyan: false,
      cap: 200,
      title: 'screenshotD (third, cyan=OFF, cap=200)'
    },
    {
      shape: 'rectangle',
      camp: 'third',
      concentrateCyan: true,
      cap: 200,
      title: 'rectangle (third, cyan=ON, cap=200)'
    },
    { shape: 'curve', camp: 'third', concentrateCyan: true, cap: 200, title: 'curve (third, cyan=ON, cap=200)' },
    { shape: 'corner', camp: 'third', concentrateCyan: true, cap: 200, title: 'corner (third, cyan=ON, cap=200)' },
    { shape: 'rectangle', camp: 'royal', concentrateCyan: false, cap: 200, title: 'rectangle (royal, cap=200)' }
  ];

  const tileW = 300;
  const tileH = 340;
  const rowH = tileH + 30;
  const totalW = tileW * 2;
  const totalH = panels.length * rowH;
  const composites: Array<{
    input: Buffer;
    raw?: { width: number; height: number; channels: 4 };
    left: number;
    top: number;
  }> = [];

  const renderTile = (shapeName: ShapeName, camp: 'third' | 'royal', rec: CaseRecord | undefined, headerLabel: string, left: number, top: number) => {
    const { target, dump } = SHAPES[shapeName];
    const parts = camp === 'third' ? THIRD_PARTS : ROYAL_PARTS;
    const part = parts.find(p => p.code === (camp === 'third' ? 'third_deco_45' : 'royal_deco_47'))!;
    const req: FillRequest = {
      whiteCamp: camp,
      parts,
      atlas,
      draft: { target, dump, activeZone: 'target' },
      options: {
        preferredLayerCount: 40,
        maxLayerCount: 200,
        blackThreshold: 16,
        positionRange: 60,
        targetCoverage: 0.99
      }
    };
    const m = describe(part, req, 0)!;
    const xs = target.pins.map(p => p.x);
    const ys = target.pins.map(p => p.y);
    const minX = Math.min(...xs),
      maxX = Math.max(...xs);
    const minY = Math.min(...ys),
      maxY = Math.max(...ys);
    const span = Math.max(maxX - minX, maxY - minY) * 1.25;
    const step = span / Math.min(tileW, tileH - 60);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const renderW = tileW;
    const renderH = tileH - 60;
    const ox = cx - (renderW * step) / 2;
    const oy = cy - (renderH * step) / 2;

    const decos = rec?.final?.decorations ?? [];
    const stack = decos
      .slice()
      .reverse()
      .map(d => place(m, { x: d.x, y: d.y }, d.scaleX, d.scaleY, (d.rotation * Math.PI) / 180, { x: 0, y: 0 }));
    const rgba = composite(stack, {
      width: renderW,
      height: renderH,
      step,
      x: ox,
      y: oy,
      zone: new Uint8Array(renderW * renderH),
      total: renderW * renderH
    });
    const pts = (poly: typeof target) => poly.pins.map(p => `${((p.x - ox) / step).toFixed(1)},${((p.y - oy) / step).toFixed(1)}`).join(' ');
    const stat = rec?.final ? `${pct(rec.final.coveredRatio)} white | ${pct(rec.final.leakRatio)} leak | ${rec.final.layers}L` : 'NO RESULT';
    const svg = `<svg width="${tileW}" height="${tileH}" xmlns="http://www.w3.org/2000/svg">
      <g transform="translate(0 30)">
        <polygon fill="none" stroke="#3baae9" stroke-width="1.8" points="${pts(target)}"/>
        <polygon fill="none" stroke="#ff9137" stroke-width="1.8" points="${pts(dump)}"/>
      </g>
      <text x="${tileW / 2}" y="20" text-anchor="middle" font-family="Arial" font-size="13" fill="#e6f1fa">${headerLabel}</text>
      <text x="${tileW / 2}" y="${tileH - 10}" text-anchor="middle" font-family="Arial" font-size="12" fill="#9fd4f5">${stat}</text>
    </svg>`;
    composites.push(
      { input: Buffer.from(rgba), raw: { width: renderW, height: renderH, channels: 4 }, left, top: top + 30 },
      { input: Buffer.from(svg), left, top }
    );
  };

  for (let row = 0; row < panels.length; row++) {
    const p = panels[row];
    const key = caseKey(p);
    const bRec = before.cases.find(c => c.key === key);
    const aRec = after.cases.find(c => c.key === key);
    const top = row * rowH;
    const titleSvg = `<svg width="${totalW}" height="24" xmlns="http://www.w3.org/2000/svg">
      <rect width="${totalW}" height="24" fill="#0f1c28"/>
      <text x="${totalW / 2}" y="17" text-anchor="middle" font-family="Arial" font-size="13" font-weight="bold" fill="#ffffff">${p.title}</text>
    </svg>`;
    composites.push({ input: Buffer.from(titleSvg), left: 0, top });
    if (bRec) {
      renderTile(p.shape, p.camp, bRec, 'BEFORE', 0, top + 24);
      renderTile(p.shape, p.camp, aRec, 'AFTER (V2)', tileW, top + 24);
    } else {
      // For new cap=300 showcase cases without a baseline entry, render the V2 diagnostic map on the left
      // alongside the V2 rendered canvas on the right.
      const { target, dump } = SHAPES[p.shape];
      const parts = p.camp === 'third' ? THIRD_PARTS : ROYAL_PARTS;
      const part = parts.find(o => o.code === (p.camp === 'third' ? 'third_deco_45' : 'royal_deco_47'))!;
      const req: FillRequest = {
        whiteCamp: p.camp,
        parts,
        atlas,
        draft: { target, dump, activeZone: 'target' },
        options: {
          preferredLayerCount: 40,
          maxLayerCount: p.cap,
          blackThreshold: 16,
          positionRange: 60,
          targetCoverage: 0.99
        }
      };
      const m = describe(part, req, 0)!;
      const xs = target.pins.map(pt => pt.x);
      const ys = target.pins.map(pt => pt.y);
      const minX = Math.min(...xs),
        maxX = Math.max(...xs);
      const minY = Math.min(...ys),
        maxY = Math.max(...ys);
      const span = Math.max(maxX - minX, maxY - minY) * 1.25;
      const step = span / Math.min(tileW, tileH - 60);
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const renderW = tileW;
      const renderH = tileH - 60;
      const ox = cx - (renderW * step) / 2;
      const oy = cy - (renderH * step) / 2;
      const shapeObj = analyzeShape(req.draft, 60)!;
      const diagGrid = makeGrid(shapeObj.polygon, shapeObj.dump, step);
      const decos = aRec?.final?.decorations ?? [];
      const stack = decos
        .slice()
        .reverse()
        .map(d => place(m, { x: d.x, y: d.y }, d.scaleX, d.scaleY, (d.rotation * Math.PI) / 180, { x: 0, y: 0 }));
      const { verifyWhiteTs } = await import('../src/lib/conversion/black-fill-v2/whiteFill');
      // Use concentrateCyan=false when visualizing already fine-verified stacks on the coarser thumbnail grid.
      const v = verifyWhiteTs(stack, diagGrid, 16, false);
      const diagRgba = new Uint8Array(renderW * renderH * 4);
      if (v) {
        const offX = Math.round((diagGrid.x - ox) / step);
        const offY = Math.round((diagGrid.y - oy) / step);
        for (let gy = 0; gy < diagGrid.height; gy++) {
          const py = gy + offY;
          if (py < 0 || py >= renderH) continue;
          for (let gx = 0; gx < diagGrid.width; gx++) {
            const px = gx + offX;
            if (px < 0 || px >= renderW) continue;
            const c = v.diagnostic.cells[gy * diagGrid.width + gx];
            if (!c) continue;
            const di = (py * renderW + px) * 4;
            if (c === 1) {
              diagRgba[di] = 235;
              diagRgba[di + 1] = 64;
              diagRgba[di + 2] = 74;
              diagRgba[di + 3] = 255;
            } else if (c === 2) {
              diagRgba[di] = 255;
              diagRgba[di + 1] = 255;
              diagRgba[di + 2] = 255;
              diagRgba[di + 3] = 255;
            } else if (c === 3) {
              diagRgba[di] = 255;
              diagRgba[di + 1] = 145;
              diagRgba[di + 2] = 55;
              diagRgba[di + 3] = 255;
            } else if (c === 4) {
              diagRgba[di] = 185;
              diagRgba[di + 1] = 85;
              diagRgba[di + 2] = 230;
              diagRgba[di + 3] = 255;
            }
          }
        }
      }
      const stat = aRec?.final ? `${pct(aRec.final.coveredRatio)} white | ${pct(aRec.final.leakRatio)} leak | ${aRec.final.layers}L` : 'NO RESULT';
      const svg = `<svg width="${tileW}" height="${tileH}" xmlns="http://www.w3.org/2000/svg">
        <text x="${tileW / 2}" y="20" text-anchor="middle" font-family="Arial" font-size="13" fill="#e6f1fa">V2 DIAGNOSTIC MAP</text>
        <text x="${tileW / 2}" y="${tileH - 10}" text-anchor="middle" font-family="Arial" font-size="12" fill="#9fd4f5">${stat}</text>
      </svg>`;
      composites.push(
        { input: Buffer.from(diagRgba), raw: { width: renderW, height: renderH, channels: 4 }, left: 0, top: top + 54 },
        { input: Buffer.from(svg), left: 0, top: top + 24 }
      );
      renderTile(p.shape, p.camp, aRec, 'V2 RENDERED CANVAS', tileW, top + 24);
    }
  }

  await sharp({
    create: { width: totalW, height: totalH, channels: 4, background: '#172534' }
  })
    .composite(composites)
    .png()
    .toFile(COMPARE_PNG_PATH);
  process.stdout.write(`Saved visual comparison: ${COMPARE_PNG_PATH}\n`);
}

function printSummaryTable(before: BenchReport | null, after: BenchReport) {
  console.log('\n=== BEFORE vs AFTER WHITE FILL BENCHMARK ===');
  console.log('| Case | Before Cov | After Cov | Δ Cov | Before Leak | After Leak | Before L | After L | Spill |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  let bSum = 0,
    aSum = 0,
    matchedCount = 0;
  let allAfterSum = 0;
  for (const a of after.cases) {
    const b = before?.cases.find(c => c.key === a.key);
    const ac = a.final?.coveredRatio ?? 0;
    const al = a.final?.leakRatio ?? 0;
    const aL = a.final?.layers ?? 0;
    const spill = a.final?.spillSamples ?? -1;
    allAfterSum += ac;
    if (b?.final) {
      const bc = b.final.coveredRatio;
      const bl = b.final.leakRatio;
      const bL = b.final.layers;
      bSum += bc;
      aSum += ac;
      matchedCount++;
      console.log(
        `| ${a.key} | ${pct(bc)} | ${pct(ac)} | ${ac - bc >= 0 ? '+' : ''}${((ac - bc) * 100).toFixed(2)}% | ${pct(bl)} | ${pct(al)} | ${bL} | ${aL} | ${spill} |`
      );
    } else {
      console.log(`| ${a.key} | N/A | ${pct(ac)} | NEW | N/A | ${pct(al)} | - | ${aL} | ${spill} |`);
    }
  }
  if (matchedCount > 0) {
    console.log(`\nMatched ${matchedCount}-case average coverage: BEFORE=${pct(bSum / matchedCount)} -> AFTER=${pct(aSum / matchedCount)}`);
  }
  console.log(`All ${after.cases.length}-case average coverage: AFTER=${pct(allAfterSum / Math.max(1, after.cases.length))}`);
  if (after.wasmBench) {
    console.log(
      `WASM validateWhiteStack: TS=${after.wasmBench.tsMsPerCall}ms/call vs WASM=${after.wasmBench.wasmMsPerCall}ms/call (${after.wasmBench.speedup}x speedup over ${after.wasmBench.iterations} iters)`
    );
  }
}

async function main() {
  mkdirSync(REPORTS_DIR, { recursive: true });
  if (process.argv.includes('--render-only')) {
    const before = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as BenchReport;
    const after = JSON.parse(readFileSync(AFTER_PATH, 'utf8')) as BenchReport;
    await renderComparisonPng(before, after);
    return;
  }
  const cases: CaseRecord[] = [];
  for (const def of CASES) {
    cases.push(await runCase(def));
  }
  const report: BenchReport = {
    label: isBaseline ? 'before' : 'after',
    timestamp: new Date().toISOString(),
    cases
  };

  if (isBaseline) {
    writeFileSync(BASELINE_PATH, JSON.stringify(report, null, 2));
    process.stdout.write(`Saved baseline: ${BASELINE_PATH}\n`);
    return;
  }

  const sampleDecos = cases.find(c => c.shape === 'screenshotD' && c.camp === 'third' && c.concentrateCyan && c.cap === 200)?.final?.decorations;
  if (sampleDecos?.length) {
    report.wasmBench = await runWasmMicroBench(sampleDecos);
  }
  writeFileSync(AFTER_PATH, JSON.stringify(report, null, 2));
  process.stdout.write(`Saved benchmark report: ${AFTER_PATH}\n`);

  const before = existsSync(BASELINE_PATH) ? (JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as BenchReport) : null;
  printSummaryTable(before, report);
  if (before) {
    await renderComparisonPng(before, report);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
