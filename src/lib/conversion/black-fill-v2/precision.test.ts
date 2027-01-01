import { bandSearch } from './edgeBands';
import { gapMap, propose } from './adaptiveFill';
import { describe as describeMaterial, materials } from './materialGeometry';
import { ensureBlackFillWasm, isBlackFillWasmEnabled, setBlackFillWasmEnabled } from './wasmKernel';
import { summarizeGaps } from '../blackAreaFillDiagnostics';
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { filterPartOptionsByCamp } from '../../../data/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { analyzeShape } from './shapeAnalysis';
import { restoreSeedStack } from './solver';
import { startBlackFillV2 } from '../blackAreaFillWorkerClient';
import { solveWhiteFill } from './whiteFill';
import { createVerifier, precisionGrid, improves, shouldPreferCoarseSeed } from './precision';
import { computeBoundarySpec, markUnreachableBoundary, measureMaterialInset } from './reachability';
import { createCompactor, createCoverageBandReplacement, createCoveragePruner, createFineCoveragePruner } from './compaction';
import { optimizeLayout, repack } from './layoutOptimizer';
import { buildFineOptShape, runShrinkOptimizeHeal } from './cleanRebuild';
import { outline as polygon } from '../../../test/blackFillFixtures';
import { place, composite } from './compositor';
import type { FillRequest, Material } from './types';

it.runIf(process.env.FILL_CASE)(
  'rechecks an exported black layout from FILL_CASE',
  async () => {
    const input = JSON.parse(readFileSync(process.env.FILL_CASE!, 'utf8'));
    const outline = ({ pins }: { pins: number[][] }) => polygon(pins);
    const request: FillRequest = {
      draft: { target: outline(input.target), dump: outline(input.dumps[0]), activeZone: 'target' },
      atlas: decodePngFile('public/assets/gaf/decorations.png'),
      parts: filterPartOptionsByCamp('deco', 'third'),
      options: {
        positionRange: 60,
        preferredLayerCount: Infinity,
        blackThreshold: input.options.blackThreshold,
        targetCoverage: 1
      }
    };
    const shape = analyzeShape(request.draft, 60)!;
    const white = process.env.FILL_WHITE === '1';
    if (white) {
      request.whiteCamp = 'third';
      request.options.concentrateCyan = process.env.FILL_CYAN !== '0';
      request.options.passes = 3;
      request.options.blackThreshold = Number(process.env.FILL_THRESHOLD ?? input.options.blackThreshold);
    }
    const seedWhite = white ? await solveWhiteFill(request, {}) : null;
    if (seedWhite) process.stdout.write(JSON.stringify([seedWhite.decorations.length, seedWhite.coveredRatio, seedWhite.leakSamples]) + '\n');
    if (white && !seedWhite) throw Error('Missing white starting layout');
    const stack = restoreSeedStack(
      seedWhite?.decorations ??
        input.decorations.rows.map(([code, x, y, scaleX, scaleY, rotation]: [string, number, number, number, number, number]) => ({
          code,
          x,
          y,
          scaleX,
          scaleY,
          rotation
        })),
      [],
      request
    );
    expect(stack.length).toBe(seedWhite?.decorations.length ?? input.result.layerCount);
    await ensureBlackFillWasm();
    const verifier = createVerifier(request, shape);
    const checked = await verifier.checkSeed(stack);
    if (typeof checked === 'string') throw Error(checked);
    process.stdout.write(JSON.stringify([checked.result.verification, checked.result.coveredRatio, checked.result.leakSamples]) + '\n');
    expect(checked.result.spillSamples).toBe(0);
    const pool = white ? [describeMaterial(request.parts.find(p => p.code === 'third_deco_45')!, request, 0)!] : await materials(request, () => undefined);
    if (process.env.FILL_SECONDS) {
      // Time only local refinement of the restored layout. Input decoding and initial validation are excluded.
      const bandsFor = bandSearch(shape, pool, verifier.grid, white, request.options.blackThreshold);
      const duration = Number(process.env.FILL_SECONDS) * 1000;
      const { grid } = verifier;
      let best = checked,
        cells = verifier.mask(best);
      const maps = () => [gapMap(grid, cells, 4), gapMap(grid, cells, 2)];
      let choices = maps();
      const counts: Record<string, number> = {};
      const start = performance.now();
      let next = 0;
      function report(final = false) {
        const v = best.result.verification!;
        const row = {
          seconds: (performance.now() - start) / 1000,
          ratio: v.covered / v.total,
          missing: v.total - v.covered,
          layers: best.stack.length,
          leaks: best.result.leakSamples,
          spill: best.result.spillSamples,
          counts
        };
        process.stdout.write(JSON.stringify(row) + '\n');
        if (final || !next) {
          const dist = new Uint16Array(cells.length);
          const { width, height } = grid;
          for (let i = 0; i < cells.length; i++) if (grid.zone[i]) dist[i] = 1 + Math.min(dist[i - 1], dist[i - width]);
          const bands = [0, 0, 0, 0, 0];
          for (let i = cells.length - 1; i >= 0; i--)
            if (grid.zone[i]) {
              dist[i] = Math.min(dist[i], 1 + Math.min(dist[i + 1], dist[i + width]));
              if (cells[i] !== 2 && grid.zone[i] === 1) bands[[1, 4, 8, 16, Infinity].findIndex(n => dist[i] <= n)]++;
            }
          const regions = summarizeGaps({ width, height, cells }, 5);
          process.stdout.write(JSON.stringify({ bands, step: grid.step, regions }) + '\n');
          if (final && process.env.FILL_OUTPUT)
            writeFileSync(process.env.FILL_OUTPUT, JSON.stringify({ row, bands, regions, verification: v, decorations: best.result.decorations }, null, 2));
        }
        next += 60000;
      }
      report();
      for (let seed = 0; performance.now() - start < duration; seed++) {
        await new Promise(resolve => setTimeout(resolve, 4));
        const gap = choices[seed % 2](Math.floor(seed / 2));
        const trial =
          (process.env.FILL_BASELINE ? null : bandsFor(best.stack, cells, seed, Infinity)) ??
          propose(best.stack, shape, pool, gap, seed, Infinity, white, request.options.blackThreshold);
        const candidate = trial ? await verifier.check(trial, best) : 'empty';
        let reason = 'noGain';
        if (typeof candidate === 'string') reason = candidate;
        else if (improves(candidate.result, best.result, 1)) {
          best = candidate;
          cells = verifier.mask(best);
          choices = maps();
          reason = 'accepted';
        }
        counts[reason] = (counts[reason] ?? 0) + 1;
        if (performance.now() - start >= next && next < duration) report();
      }
      report(true);
      expect(best.result.spillSamples).toBe(0);
      return;
    }
    const gaps = gapMap(verifier.grid, verifier.mask(checked), 2);
    let best = checked;
    for (let seed = 0; seed < 40; seed++) {
      const trial = propose(best.stack, shape, pool, gaps(seed), seed, Infinity, white, request.options.blackThreshold);
      if (!trial) continue;
      const candidate = await verifier.check(trial, best);
      if (typeof candidate !== 'string' && improves(candidate.result, best.result, 1)) best = candidate;
    }
    process.stdout.write(JSON.stringify(best.result.verification) + '\n');
    expect(best.result.coveredRatio).toBeGreaterThan(checked.result.coveredRatio);
    expect(best.result.spillSamples).toBe(0);
    expect(best.result.leakSamples).toBeLessThanOrEqual(checked.result.leakSamples);
  },
  Number(process.env.FILL_SECONDS ?? 0) * 1000 + 60000
);

function fixture(white: boolean) {
  const request: FillRequest = {
    whiteCamp: white ? 'third' : undefined,
    parts: [],
    atlas: { width: 1, height: 1, rgba: new Uint8Array(4) },
    draft: {
      target: polygon([
        [-5, -5],
        [5, -5],
        [5, 5],
        [-5, 5]
      ]),
      dump: polygon([
        [-1, -1],
        [1, -1],
        [0, 1]
      ]),
      activeZone: 'target'
    },
    options: { preferredLayerCount: Infinity, blackThreshold: 4, targetCoverage: 1, positionRange: 60 }
  };
  const rgba = new Uint8Array(16 * 16 * 4).fill(255);
  if (!white) for (let i = 0; i < rgba.length; i += 4) rgba.fill(0, i, i + 3);
  const m = {
    part: { id: 'test', code: 'test', label: 'test' },
    width: 16,
    height: 16,
    originX: -8,
    originY: -8,
    rgba,
    core: { x: 0, y: 0 },
    hull: [
      { x: -9, y: -9 },
      { x: 9, y: -9 },
      { x: 9, y: 9 },
      { x: -9, y: 9 }
    ]
  } as Material;
  const shape = analyzeShape(request.draft, 60)!;
  return { request, shape, m };
}

for (const white of [false, true])
  it((white ? 'white' : 'black') + ' verifies tiled and whole layouts identically and enforces hard caps', async () => {
    const { request, shape, m } = fixture(white);
    const p = place(m, { x: 2, y: 2 }, 0.1, 0.1, 0);
    const v = createVerifier(request, shape);
    const a = await v.check([p]),
      b = await createVerifier(request, shape, 4096).check([p]);
    if (typeof a === 'string' || typeof b === 'string') throw Error('Expected valid layout');
    expect(a.result.verification).toEqual(b.result.verification);
    expect(a.result.coveredRatio).toBeGreaterThan(0);
    expect(await v.check([place(m, { x: 5, y: 2 }, 0.1, 0.1, 0)])).toBe('outside');
    const identical = await v.check([p], a);
    if (typeof identical === 'string') throw Error(identical);
    expect(identical.tiles.every((tile, i) => tile === a.tiles[i])).toBe(true);
    const two = { ...a.result, decorations: [...a.result.decorations, ...a.result.decorations] };
    expect(improves(a.result, two, a.result.coveredRatio)).toBe(true);
    expect(improves({ ...a.result, spillSamples: 1 }, two, 1)).toBe(false);
    expect(improves({ ...a.result, coveredRatio: 0 }, two, 1)).toBe(false);
    request.options.maxLayerCount = 1;
    expect(await v.check([p, p])).toBe('limit');
  }, 20000);

it.each([
  { white: false, wasm: false },
  { white: false, wasm: true },
  { white: true, wasm: false },
  { white: true, wasm: true }
])(
  'classifies transparent tiles exactly with sparse backdrop and boundary zones ($white, $wasm)',
  async ({ white, wasm }) => {
    const enabled = isBlackFillWasmEnabled();
    setBlackFillWasmEnabled(wasm);
    try {
      if (wasm) expect(await ensureBlackFillWasm()).not.toBeNull();
      const { request, m } = fixture(white);
      request.draft.target = polygon([
        [-5, -2],
        [5, -2],
        [5, 2],
        [-5, 2]
      ]);
      request.draft.dump = polygon([
        [-1, -0.5],
        [1, -0.5],
        [1, 0.5],
        [-1, 0.5]
      ]);
      request.options.minDecoScale = 0.05;
      // The foreground and colored backdrop are disjoint. Empty foreground
      // tiles with a backdrop must still incur the normal visible/exposed loss.
      const part = {
        id: 'background-test',
        code: 'background-test',
        label: 'background-test',
        category: 'deco' as const,
        mockKind: 'deco' as const,
        icon: '',
        accent: '',
        secondary: '',
        atlas: { texture: '', x: 0, y: 0, width: 2, height: 2, pivotX: 1, pivotY: 1, scale: 1 }
      };
      request.parts = [part];
      request.atlas = {
        width: 2,
        height: 2,
        rgba: new Uint8Array([255, 40, 80, 255, 255, 40, 80, 255, 255, 40, 80, 255, 255, 40, 80, 255])
      };
      request.underlay = [
        {
          id: 'bg',
          assetId: part.id,
          code: part.code,
          name: 'bg',
          x: 3,
          y: 0,
          scaleX: 0.4,
          scaleY: 0.4,
          rotation: 0,
          visible: true,
          opacity: 0.75
        }
      ];
      const shape = analyzeShape(request.draft, 60);
      if (!shape) throw Error('Invalid sparse layout fixture');
      const foreground = place(m, { x: -3, y: 0 }, 0.11, 0.11, 0);
      const hidden = place(m, { x: -3, y: 0 }, 0.05, 0.05, 0);
      const stack = [hidden, foreground];
      const tiled = createVerifier(request, shape, 128, [m], async () => undefined);
      // A single tile always contains the foreground and cannot take the
      // transparent-tile shortcut, serving as an independent raster reference.
      const whole = createVerifier(request, shape, 8192, [m], async () => undefined);
      const a = await tiled.check(stack);
      const b = await whole.check(stack);
      if (typeof a === 'string' || typeof b === 'string') throw Error('Expected valid sparse layout');
      expect(a.result.verification?.excludedBoundary).toBeGreaterThan(0);
      expect(a.result.verification).toEqual(b.result.verification);
      for (const key of ['coveredRatio', 'leakSamples', 'visibleColorSamples', 'exposedSamples', 'largestLeakArea', 'spillSamples'] as const) {
        expect(a.result[key]).toBe(b.result[key]);
      }
      expect(a.result.backgroundLoss).toBeCloseTo(b.result.backgroundLoss, 12);
      if (!white) expect(a.result.backgroundLoss).toBeGreaterThan(0);
      else expect(a.result.exposedSamples).toBeGreaterThan(0);
      expect(Buffer.compare(tiled.mask(a), whole.mask(b))).toBe(0);
      expect(a.tiles.some(t => !t.stack.length && t.cells.some(c => c === 1))).toBe(true);
      expect(await tiled.prescreenCompact([foreground], a)).toBe(await whole.prescreenCompact([foreground], b));
      const compacted = await tiled.check([foreground], a, true);
      const reference = await whole.check([foreground], b, true);
      expect(typeof compacted).toBe(typeof reference);
      if (typeof compacted === 'string' || typeof reference === 'string') expect(compacted).toBe(reference);
      else expect(Buffer.compare(tiled.mask(compacted), whole.mask(reference))).toBe(0);
    } finally {
      setBlackFillWasmEnabled(enabled);
    }
  },
  30_000
);

it('finds a subpixel spill between coarse samples even if the supplied hull omits the fringe', async () => {
  const { request, shape, m } = fixture(false);
  // Deliberately incomplete hull isolates the raster check from geometric rejection.
  const p = place({ ...m, hull: m.hull.map(({ x, y }) => ({ x: x / 2, y: y / 2 })) }, { x: 4.585, y: 2 }, 0.05, 0.05, 0);
  const coarse = precisionGrid(shape, 1);
  const px = composite([p], coarse);
  expect(coarse.zone.some((z, i) => !z && px[i * 4 + 3] >= 8)).toBe(false);
  expect(await createVerifier(request, shape).check([p])).toBe('outside');
});
it('rejects even alpha 1 outside white before raster thresholding', async () => {
  const { request, shape, m } = fixture(true);
  const faint = { ...m, rgba: m.rgba.slice(), hull: m.hull.map(({ x, y }) => ({ x: x / 2, y: y / 2 })) };
  for (let i = 3; i < faint.rgba.length; i += 4) faint.rgba[i] = 1;
  const pose = place(faint, { x: 4.7, y: 2 }, 0.05, 0.05, 0);
  expect(await createVerifier(request, shape).check([pose])).toBe('outside');
});

it('keeps white coverage search open past the target until explicit compaction', async () => {
  const { request, shape, m } = fixture(true);
  request.options.targetCoverage = 0.001;
  const verifier = createVerifier(request, shape);
  const a = place(m, { x: 2, y: 2 }, 0.1, 0.1, 0);
  const b = place(m, { x: -2, y: 2 }, 0.1, 0.1, 0);
  const first = await verifier.check([a]);
  if (typeof first === 'string') throw Error(first);
  expect(first.result.coveredRatio).toBeGreaterThan(request.options.targetCoverage);
  const next = await verifier.check([a, b], first);
  if (typeof next === 'string') throw Error(next);
  expect(next.result.coveredRatio).toBeGreaterThan(first.result.coveredRatio);
  expect(await verifier.check([a, b], first, true)).toBe('noGain');
});

it('accepts unlimited white search with a finite construction pass', async () => {
  const { request } = fixture(true);
  request.atlas = decodePngFile('public/assets/gaf/decorations.png');
  request.parts = filterPartOptionsByCamp('deco', 'third');
  request.draft.target = polygon([
    [-16, -12],
    [16, -12],
    [16, 12],
    [-16, 12]
  ]);
  request.draft.dump = polygon([
    [-2, -2],
    [2, -2],
    [2, 2],
    [-2, 2]
  ]);
  request.options.passes = 1;
  request.options.concentrateCyan = false;
  const result = await solveWhiteFill(request, {});
  expect(result?.decorations.length).toBeGreaterThan(0);
}, 30000);
it('keeps coarse previews private and ignores late messages after apply', () => {
  const workers: MockWorker[] = [];
  class MockWorker {
    constructor() {
      workers.push(this);
    }
    postMessage = vi.fn();
    terminate = vi.fn();
    onmessage = vi.fn();
  }
  vi.stubGlobal('Worker', MockWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
  try {
    const { request } = fixture(true);
    request.options.precisionSearch = true;
    const update = vi.fn();
    const session = startBlackFillV2(request, update, vi.fn());
    const [verify, search] = workers;
    const draft = { coveredRatio: 1, decorations: [{}, {}] };
    search.onmessage({ data: { type: 'progress', progress: { best: draft, pass: 1, layouts: 1 } } });
    expect(session.stopAndApply()).toBeNull();
    expect(update.mock.lastCall?.[0].best).toBeNull();
    const best = { ...draft, verification: { scale: 8, covered: 10, total: 10 } };
    verify.onmessage({ data: { best } });
    expect(update.mock.lastCall?.[0].phase).not.toBe('compact');
    expect(search.terminate).toHaveBeenCalled();
    expect(verify.terminate).not.toHaveBeenCalled();
    const reduced = { ...best, decorations: [{}] };
    verify.onmessage({ data: { best: reduced } });
    expect(session.stopAndApply()).toBe(reduced);
    expect(verify.terminate).toHaveBeenCalled();
    verify.onmessage({ data: { best } });
    expect(update.mock.lastCall?.[0].best).toBe(reduced);
    expect(session.stopAndApply()).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('measures material hull-to-solid inset with a finite fallback at low threshold', () => {
  const atlas = decodePngFile('public/assets/gaf/decorations.png');
  const thirdParts = filterPartOptionsByCamp('deco', 'third');
  const royalParts = filterPartOptionsByCamp('deco', 'royal');
  const dummyDraft = {
    target: polygon([
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10]
    ]),
    dump: polygon([
      [-2, -2],
      [2, -2],
      [0, 2]
    ]),
    activeZone: 'target' as const
  };
  const blackMat = describeMaterial(
    thirdParts.find(p => p.code === 'third_deco_40')!,
    {
      draft: dummyDraft,
      atlas,
      parts: thirdParts,
      options: { positionRange: 60, preferredLayerCount: Infinity, targetCoverage: 1, blackThreshold: 4 }
    },
    0
  )!;
  const whiteThird = describeMaterial(
    thirdParts.find(p => p.code === 'third_deco_45')!,
    {
      draft: dummyDraft,
      atlas,
      parts: thirdParts,
      options: { positionRange: 60, preferredLayerCount: Infinity, targetCoverage: 1, blackThreshold: 4 }
    },
    0
  )!;
  const whiteRoyalLow = describeMaterial(
    royalParts.find(p => p.code === 'royal_deco_47')!,
    {
      draft: dummyDraft,
      atlas,
      parts: royalParts,
      options: { positionRange: 60, preferredLayerCount: Infinity, targetCoverage: 1, blackThreshold: 4 }
    },
    0
  )!;

  expect(measureMaterialInset(blackMat, false, 4).minSolidInset).toBeCloseTo(1.0, 2);
  expect(measureMaterialInset(whiteThird, true, 4).minSolidInset).toBeCloseTo(1.973, 2);
  const lowInset = measureMaterialInset(whiteRoyalLow, true, 4).minSolidInset;
  expect(Number.isFinite(lowInset)).toBe(true);
  expect(lowInset).toBe(2.0);
  expect(computeBoundarySpec([blackMat], false, 4).edgeDeadZone).toBeCloseTo(0.00125, 5);
});

it('excludes unreachable boundary cells while keeping zero spill and foreground leak checks', async () => {
  const { request, shape, m } = fixture(false);
  const p = place(m, { x: 2, y: 2 }, 0.1, 0.1, 0);
  const g = precisionGrid(shape, 8);
  const beforeTotal = g.total;
  const excluded = markUnreachableBoundary(g, shape, { edgeDeadZone: 0.05, minCaliperWidth: 10, minScale: 0.001 });
  expect(excluded).toBeGreaterThan(0);
  expect(g.total).toBe(beforeTotal - excluded);
  expect(g.zone.some(z => z === 3)).toBe(true);

  const reqWithBg: FillRequest = {
    ...request,
    underlay: [
      {
        id: 'bg',
        assetId: 'bg',
        code: 'bg',
        name: 'bg',
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        visible: true,
        opacity: 1
      }
    ]
  };
  const wideMat = { ...m, hull: m.hull.map(({ x, y }) => ({ x: x * 1.5, y: y * 1.5 })) };
  const v2 = createVerifier(reqWithBg, shape, 128, [wideMat]);
  const c2 = await v2.check([p]);
  if (typeof c2 === 'string') throw Error(c2);
  expect(c2.result.verification?.excludedBoundary).toBeGreaterThan(0);
  expect(c2.result.spillSamples).toBe(0);
  expect(await v2.check([place(m, { x: 5, y: 2 }, 0.1, 0.1, 0)])).toBe('outside');
}, 20000);

it('compacts exact duplicates and redundant layers with binary-split fallback', async () => {
  const { request, shape, m } = fixture(false);
  const big = place(m, { x: 2, y: 2 }, 0.15, 0.15, 0);
  const buried = place(m, { x: 2, y: 2 }, 0.05, 0.05, 0);
  const stack = [buried, buried, big];
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check(stack);
  if (typeof initial === 'string') throw Error(initial);

  const compactor = createCompactor();
  let best = initial;
  for (let i = 0; i < 10; i++) {
    const trial = compactor.next(best);
    if (!trial) break;
    const checked = await verifier.check(trial, best);
    if (typeof checked !== 'string' && improves(checked.result, best.result, best.result.coveredRatio)) {
      best = checked;
      compactor.onAccepted(best, false);
    }
  }
  expect(best.stack.length).toBe(1);
}, 20000);

it('enforces total-coverage lossless lock when compact=true even below target coverage', async () => {
  const { request, shape, m } = fixture(false);
  const p1 = place(m, { x: 2, y: 2 }, 0.1, 0.1, 0);
  const p2 = place(m, { x: -2, y: -2 }, 0.1, 0.1, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check([p1, p2]);
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.result.coveredRatio).toBeLessThan(1);

  // Removing p2 drops total covered cells -> MUST be rejected with noGain under compact=true.
  const dropResult = await verifier.check([p1], initial, true);
  expect(dropResult).toBe('noGain');
  expect(
    improves(
      {
        ...initial.result,
        coveredRatio: initial.result.coveredRatio - 0.01,
        decorations: [initial.result.decorations[0]]
      },
      initial.result,
      1,
      true
    )
  ).toBe(false);
  expect(improves({ ...initial.result, decorations: [initial.result.decorations[0]] }, initial.result, 1, true)).toBe(true);

  // Replacing [p1, p2] with a single larger pose at a shifted location that covers >= total cells MUST be accepted!
  const repl = place(m, { x: 0, y: 0 }, 0.22, 0.22, 0);
  const swapResult = await verifier.check([repl], initial, true);
  expect(typeof swapResult).not.toBe('string');
  if (typeof swapResult !== 'string') {
    expect(swapResult.result.coveredRatio).toBeGreaterThanOrEqual(initial.result.coveredRatio);
    expect(swapResult.result.spillSamples).toBe(0);
  }
}, 20000);

it('supports setMode, setPaused, and resumeDecorations in precision session client', () => {
  const workers: MockWorker[] = [];
  class MockWorker {
    constructor() {
      workers.push(this);
    }
    postMessage = vi.fn();
    terminate = vi.fn();
    onmessage = vi.fn();
  }
  vi.stubGlobal('Worker', MockWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
  try {
    const { request } = fixture(false);
    request.options.precisionSearch = true;
    const update = vi.fn();
    const session = startBlackFillV2(request, update, vi.fn(), {
      initialMode: 'compact',
      resumeDecorations: [
        {
          id: 'x',
          assetId: 'x',
          code: 'x',
          name: 'x',
          x: 0,
          y: 0,
          scaleX: 0.1,
          scaleY: 0.1,
          rotation: 0,
          visible: true,
          opacity: 1
        }
      ]
    });
    // Only the precision verifier worker should spawn when resuming directly into compact mode.
    expect(workers).toHaveLength(1);
    const [verifier] = workers;
    expect(verifier.postMessage).toHaveBeenCalledWith(expect.objectContaining({ initialMode: 'compact' }));
    session.setPaused?.(true);
    expect(verifier.postMessage).toHaveBeenCalledWith({ control: 'pause' });
    session.setPaused?.(false);
    expect(verifier.postMessage).toHaveBeenCalledWith({ control: 'resume' });
    session.setMode?.('coverage');
    // Mode revisions prevent an older worker status from restoring stale UI state.
    expect(verifier.postMessage).toHaveBeenCalledWith({ control: 'setMode', mode: 'coverage', revision: 1 });
    session.cancel();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('absorbs overlapping neighbor layers via compaction absorb stage', async () => {
  const { request, shape, m } = fixture(false);
  const host = place(m, { x: 2, y: 2 }, 0.12, 0.12, 0);
  const tiny = place(m, { x: 2.3, y: 2 }, 0.06, 0.06, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check([tiny, host]);
  if (typeof initial === 'string') throw Error(initial);
  const compactor = createCompactor(shape, 0.05);
  let best = initial;
  for (let i = 0; i < 24; i++) {
    const trial = compactor.next(best);
    if (!trial) break;
    const checked = await verifier.check(trial, best, true);
    if (typeof checked !== 'string' && improves(checked.result, best.result, 1, true)) {
      best = checked;
      compactor.onAccepted(best, compactor.getStage() === 'absorb');
    }
  }
  expect(best.stack.length).toBeLessThanOrEqual(initial.stack.length);
  expect(best.result.coveredRatio).toBeGreaterThanOrEqual(initial.result.coveredRatio);
}, 20000);

it('uses incremental dirty-tile diff identically to full eval and unlocks z===3 pruning via rankRedundancy', async () => {
  const { request, shape, m } = fixture(false);
  const big = place(m, { x: 2, y: 2 }, 0.16, 0.16, 0);
  const buried = place(m, { x: 2, y: 2 }, 0.06, 0.06, 0);
  const other = place(m, { x: -2, y: -2 }, 0.12, 0.12, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check([buried, big, other]);
  if (typeof initial === 'string') throw Error(initial);

  const report = verifier.rankRedundancy(initial);
  expect(report.soleSolid[0]).toBe(0);
  expect(report.soleSolid[1]).toBeGreaterThan(0);
  expect(report.soleSolid[2]).toBeGreaterThan(0);

  // Incremental deletion check matches fresh check.
  const inc = await verifier.check([big, other], initial, true);
  const fresh = await verifier.check([big, other]);
  if (typeof inc === 'string' || typeof fresh === 'string') throw Error('Expected valid check');
  expect(inc.result.verification).toEqual(fresh.result.verification);
  expect(inc.result.leakSamples).toBe(fresh.result.leakSamples);

  const compactor = createCompactor(shape, 0.05, verifier.rankRedundancy);
  let best = initial;
  for (let i = 0; i < 16; i++) {
    const trial = compactor.next(best);
    if (!trial) break;
    const checked = await verifier.check(trial, best, true);
    if (typeof checked !== 'string' && improves(checked.result, best.result, 1, true)) {
      best = checked;
      compactor.onAccepted(best, compactor.getStage() === 'absorb');
    }
  }
  expect(best.stack.length).toBe(2);
  expect(best.result.coveredRatio).toBe(initial.result.coveredRatio);
}, 20000);

it('enforces minLayerGainCells in coverage mode and supports 4x prescreenCompact', async () => {
  const { request, shape, m } = fixture(false);
  const big = place(m, { x: 2, y: 2 }, 0.16, 0.16, 0);
  const buried = place(m, { x: 2, y: 2 }, 0.06, 0.06, 0);
  const other = place(m, { x: -2, y: -2 }, 0.12, 0.12, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check([buried, big, other]);
  if (typeof initial === 'string') throw Error(initial);

  // Adding a layer with tiny gain (< 256 cells) should be rejected when minLayerGainCells=256.
  const baseRes = initial.result;
  const tinyAdd = {
    ...baseRes,
    decorations: [...baseRes.decorations, baseRes.decorations[0]],
    coveredRatio: baseRes.coveredRatio + 0.0001,
    verification: {
      scale: 8 as const,
      covered: (baseRes.verification?.covered ?? 0) + 10,
      total: baseRes.verification?.total ?? 1000
    }
  };
  expect(improves(tinyAdd, baseRes, 1, false, 0.0002, 256)).toBe(false);
  const bigAdd = {
    ...tinyAdd,
    verification: {
      scale: 8 as const,
      covered: (baseRes.verification?.covered ?? 0) + 300,
      total: baseRes.verification?.total ?? 1000
    }
  };
  expect(improves(bigAdd, baseRes, 1, false, 0.0002, 256)).toBe(true);

  // 4x prescreen passes dropping buried layer, rejects dropping essential layer `other`.
  expect(await verifier.prescreenCompact([big, other], initial)).toBe(true);
  expect(await verifier.prescreenCompact([buried, big], initial)).toBe(false);

  // Compactor starts directly at trim_dupes for instant duplicate-group binary trimming.
  const compactor = createCompactor(shape, 0.05, verifier.rankRedundancy, { pool: [m], white: false, threshold: 4 });
  expect(compactor.getStage()).toBe('trim_dupes');
}, 20000);

it('enforces bounded compactFloorCells without drifting and trims duplicate groups', async () => {
  const { request, shape, m } = fixture(false);
  const a = place(m, { x: 2, y: 2 }, 0.16, 0.16, 0);
  const b = place(m, { x: -2, y: -2 }, 0.16, 0.16, 0);
  const c = place(m, { x: -2, y: 2 }, 0.1, 0.1, 0);
  const dupes = [a, a, a, a, b, c].map(p => ({ ...p }));
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check(dupes);
  if (typeof initial === 'string') throw Error(initial);

  // Measure exact covered cells without `c` to verify floor enforcement precisely.
  const withoutC = await verifier.check(dupes.slice(0, 5));
  if (typeof withoutC === 'string') throw Error(withoutC);
  const floorCells = withoutC.result.verification!.covered;
  const floorRatio = floorCells / initial.result.verification!.total;
  const dropped = await verifier.check(dupes.slice(0, 5), initial, true, floorCells);
  expect(typeof dropped).not.toBe('string');
  if (typeof dropped !== 'string') {
    expect(improves(dropped.result, initial.result, 1, true, 0.0002, 0, floorRatio)).toBe(true);
    // Tightening floor by 1 cell rejects the same drop.
    expect(await verifier.check(dupes.slice(0, 5), initial, true, floorCells + 1)).toBe('noGain');
    // Strict zero-drop rejects dropping an essential layer.
    expect(await verifier.check(dupes.slice(0, 5), initial, true)).toBe('noGain');
  }

  // Compactor stage 0 trims a genuinely redundant 10x duplicate group buried under `cover` under strict 0-drop.
  const opaqueRgba = new Uint8Array(m.rgba.length);
  for (let i = 0; i < opaqueRgba.length; i += 4) {
    opaqueRgba[i] = 0;
    opaqueRgba[i + 1] = 0;
    opaqueRgba[i + 2] = 0;
    opaqueRgba[i + 3] = 255;
  }
  const opaqueM = { ...m, rgba: opaqueRgba };
  const solidA = place(opaqueM, { x: 2, y: 2 }, 0.1, 0.1, 0);
  const cover = place(opaqueM, { x: 2, y: 2 }, 0.22, 0.22, 0);
  const stack10 = [...Array.from({ length: 10 }, () => ({ ...solidA })), cover, b];
  const init10 = await verifier.check(stack10);
  if (typeof init10 === 'string') throw Error(init10);
  const compactor = createCompactor(shape, 0.05, verifier.rankRedundancy, {
    pool: [opaqueM],
    white: false,
    threshold: 4
  });
  expect(compactor.getStage()).toBe('trim_dupes');
  let accepted: typeof init10 | null = null;
  for (let step = 0; step < 4; step++) {
    const trial = compactor.next(init10);
    if (!trial) break;
    const res = await verifier.check(trial, init10, true);
    if (typeof res !== 'string') {
      accepted = res;
      break;
    }
  }
  expect(accepted).not.toBeNull();
  expect(accepted!.stack.length).toBeLessThan(stack10.length);
}, 20000);

it('allows leak headroom within maxLeakRatio at 0% compact and never drops duplicate pairs together', async () => {
  const { request, shape, m } = fixture(false);
  const a = place(m, { x: 2, y: 2 }, 0.16, 0.16, 0);
  const b = place(m, { x: -2, y: -2 }, 0.12, 0.12, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check([a, b]);
  if (typeof initial === 'string') throw Error(initial);

  // At 0% compact (no coverage drop allowed), a net coverage drop MUST still be rejected.
  const baseRes = initial.result;
  const leakyDrop = {
    ...baseRes,
    decorations: [baseRes.decorations[0]],
    coveredRatio: baseRes.coveredRatio - 0.0001,
    leakSamples: baseRes.leakSamples + 5,
    visibleColorSamples: (baseRes.visibleColorSamples ?? 0) + 5,
    verification: {
      scale: 8 as const,
      covered: (baseRes.verification?.covered ?? 0) - 10,
      total: baseRes.verification?.total ?? 100000
    }
  };
  expect(improves(leakyDrop, baseRes, 1, true, 0.0002, 0)).toBe(false);
  // Same or higher coverage with leak increase still under maxLeakRatio (0.02%) MUST be accepted even at 0%!
  const leakySameCov = {
    ...baseRes,
    decorations: [baseRes.decorations[0]],
    leakSamples: baseRes.leakSamples + 5,
    visibleColorSamples: (baseRes.visibleColorSamples ?? 0) + 5
  };
  expect(improves(leakySameCov, baseRes, 1, true, 0.0002, 0)).toBe(true);
  // Still reject if leaks exceed maxLeakRatio.
  const tooLeaky = { ...leakySameCov, leakSamples: Math.ceil((baseRes.verification?.total ?? 100000) * 0.0002) + 10 };
  expect(improves(tooLeaky, baseRes, 1, true, 0.0002, 0)).toBe(false);
  // With drop budget > 0 and leaks still under maxLeakRatio (0.02%), accept!
  const floorRatio = baseRes.coveredRatio - 0.001;
  expect(improves(leakyDrop, baseRes, 1, true, 0.0002, 0, floorRatio)).toBe(true);
  // Still reject if leaks exceed maxLeakRatio even with drop budget.
  const tooLeakyDrop = { ...leakyDrop, leakSamples: Math.ceil((baseRes.verification?.total ?? 100000) * 0.0002) + 10 };
  expect(improves(tooLeakyDrop, baseRes, 1, true, 0.0002, 0, floorRatio)).toBe(false);

  // Compactor must advance from failed Pass 1A singleton to Pass 1B budget prune instead of deadlocking.
  const fakeRank = () => ({
    soleSolid: Uint32Array.of(0, 5),
    soleMask: Uint32Array.of(0, 0),
    gridScale: 2 as const
  });
  const compactor = createCompactor(shape, 0.05, fakeRank, { pool: [m], white: false, threshold: 4 }, () => ({
    allowDrop: true,
    remainingCells4x: 100
  }));
  const t1 = compactor.next(initial);
  expect(t1).not.toBeNull();
  expect(t1![0]).toBe(b);
  let sawDropB = false;
  for (let step = 0; step < 5; step++) {
    const t = compactor.next(initial);
    if (t && t.length === 1 && t[0] === a) {
      sawDropB = true;
      break;
    }
  }
  expect(sawDropB).toBe(true);

  // Pass 1A MUST never queue both copies of an identical poseKey pair in the same batch.
  const dup1 = place(m, { x: 1, y: 1 }, 0.14, 0.14, 0);
  const dup2 = place(m, { x: 1, y: 1 }, 0.14, 0.14, 0);
  const initPair = await verifier.check([dup1, dup2, b]);
  if (typeof initPair === 'string') throw Error(initPair);
  const zeroRank = () => ({
    soleSolid: Uint32Array.of(0, 0, 50),
    soleMask: Uint32Array.of(0, 0, 0),
    gridScale: 2 as const
  });
  const pairComp = createCompactor(shape, 0.05, zeroRank, { pool: [m], white: false, threshold: 4 }, () => ({
    allowDrop: false,
    remainingCells4x: 0
  }));
  // Skip trim_dupes (which removes 1 copy of the pair) or check that trial always keeps >= 1 copy.
  const firstTrial = pairComp.next(initPair);
  expect(firstTrial).not.toBeNull();
  expect(firstTrial!.some(p => p === dup1 || p === dup2)).toBe(true);
}, 20000);

it('enforces 2x minLayerGainCells for tiny (<0.08) additions and protects structural layers via Silhouette Guard', async () => {
  const { request, shape, m } = fixture(false);
  const big = place(m, { x: 2, y: 2 }, 0.16, 0.16, 0);
  const tiny = place(m, { x: -2, y: -2 }, 0.06, 0.06, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const initial = await verifier.check([big]);
  if (typeof initial === 'string') throw Error(initial);

  // Adding a < 0.08 micro-layer requires 2x minLayerGainCells (512 cells when minLayerGainCells=256).
  const baseRes = initial.result;
  const tinyDeco = { ...baseRes.decorations[0], scaleX: 0.06, scaleY: 0.06 };
  const addTinySmall = {
    ...baseRes,
    decorations: [...baseRes.decorations, tinyDeco],
    coveredRatio: baseRes.coveredRatio + 0.001,
    verification: {
      scale: 8 as const,
      covered: (baseRes.verification?.covered ?? 0) + 300,
      total: baseRes.verification?.total ?? 100000
    }
  };
  expect(improves(addTinySmall, baseRes, 1, false, 0.0002, 256)).toBe(false);
  const addTinyBig = {
    ...addTinySmall,
    verification: {
      scale: 8 as const,
      covered: (baseRes.verification?.covered ?? 0) + 600,
      total: baseRes.verification?.total ?? 100000
    }
  };
  expect(improves(addTinyBig, baseRes, 1, false, 0.0002, 256)).toBe(true);

  // Silhouette Guard must skip structural (>=0.12) layer exceeding maxSingleLayerDrop2x while still pruning tiny layer.
  const initBoth = await verifier.check([big, tiny]);
  if (typeof initBoth === 'string') throw Error(initBoth);
  const rank = () => ({ soleSolid: Uint32Array.of(80, 10), soleMask: Uint32Array.of(0, 0), gridScale: 2 as const });
  const compactor = createCompactor(shape, 0.05, rank, { pool: [m], white: false, threshold: 4 }, () => ({
    allowDrop: true,
    remainingCells4x: 500,
    maxSingleLayerDrop2x: 30
  }));
  const trial = compactor.next(initBoth);
  expect(trial).not.toBeNull();
  expect(trial!.length).toBe(1);
  // Must keep `big` (structural) and drop `tiny`!
  expect(trial![0]).toBe(big);
}, 20000);

it('optimizeLayout and repack enforce minScale and shrink redundant layers cleanly', async () => {
  await ensureBlackFillWasm();
  const atlas = decodePngFile('public/assets/gaf/decorations.png');
  const parts = filterPartOptionsByCamp('deco', 'third');
  const req: FillRequest = {
    draft: {
      target: polygon([
        [-12, -12],
        [12, -12],
        [12, 12],
        [-12, 12]
      ]),
      dump: polygon([
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2]
      ]),
      activeZone: 'target'
    },
    atlas,
    parts,
    options: {
      positionRange: 60,
      preferredLayerCount: Infinity,
      targetCoverage: 1,
      blackThreshold: 4,
      minDecoScale: 0.05,
      maxLeakRatio: 0.0002
    }
  };
  const shape = analyzeShape(req.draft, 60)!;
  const fineShape = await buildFineOptShape(req, shape, 96);
  const m = describeMaterial(parts.find(p => p.code === 'third_deco_40')!, req, 0)!;
  const minScale = 0.05;
  const base = place(m, { x: 0, y: 0 }, 0.06, 0.06, 0, m.core);
  const dupes = Array.from({ length: 10 }, (_, i) => place(m, { x: ((i % 3) - 1) * 0.1, y: (Math.floor(i / 3) - 1) * 0.1 }, 0.06, 0.06, 0, m.core));
  const stack = [base, ...dupes];
  const opted = await optimizeLayout(
    stack,
    fineShape,
    4,
    () => undefined,
    async () => undefined,
    1,
    85,
    minScale
  );
  for (const p of opted) {
    expect(Math.min(Math.abs(p.sx), Math.abs(p.sy))).toBeGreaterThanOrEqual(minScale);
  }
  const repacked = await repack(
    stack,
    6,
    fineShape,
    4,
    () => undefined,
    async () => undefined,
    85,
    minScale
  );
  expect(repacked.length).toBeLessThanOrEqual(6);
  for (const p of repacked) {
    expect(Math.min(Math.abs(p.sx), Math.abs(p.sy))).toBeGreaterThanOrEqual(minScale);
  }
  // Build a valid pure-black synthetic sprite so 8x checkSeed passes without MAX_PATCH rejection.
  const pureRgba = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    pureRgba[i * 4] = 0;
    pureRgba[i * 4 + 1] = 0;
    pureRgba[i * 4 + 2] = 0;
    pureRgba[i * 4 + 3] = 255;
  }
  const pureM: Material = {
    ...m,
    width: 16,
    height: 16,
    originX: -8,
    originY: -8,
    rgba: pureRgba,
    core: { x: 0, y: 0 },
    pivot: { x: 0, y: 0 },
    hull: [
      { x: -8, y: -8 },
      { x: 8, y: -8 },
      { x: 8, y: 8 },
      { x: -8, y: 8 }
    ],
    area: 256,
    blackArea: 256,
    colorArea: 0,
    ratio: 0,
    rimLength: 16
  };
  const pureStack = Array.from({ length: 10 }, (_, i) => place(pureM, { x: ((i % 2) - 0.5) * 0.2, y: 0 }, 0.4, 0.4, 0, pureM.core));
  const verifier = createVerifier(req, shape, 128, [pureM]);
  const initial = await verifier.checkSeed(pureStack);
  if (typeof initial === 'string') throw Error(initial);
  const res = await runShrinkOptimizeHeal({
    best: initial,
    fineShape,
    shape,
    pool: [pureM],
    verifier,
    white: false,
    threshold: 4,
    minScale,
    maxLeakRatio: 0.0002,
    compactMaxDropRatio: 0.005,
    compactFloor: {
      cells: Math.max(1, Math.floor((initial.result.verification?.covered ?? 1) * 0.99)),
      ratio: Math.max(0.01, initial.result.coveredRatio - 0.005)
    },
    round: 0
  });
  expect(res).not.toBeNull();
  expect(res!.stack.length).toBeLessThan(initial.stack.length);
  expect(res!.result.spillSamples).toBe(0);
}, 25000);

it('allows a verified white fan to replace a spotless seed within the selected leak budget', async () => {
  const { improvesWhite } = await import('./whitePrecision');
  const { request, shape, m } = fixture(true);
  const verifier = createVerifier(request, shape);
  const seed = await verifier.check([place(m, { x: 2, y: 2 }, 0.1, 0.1, 0)]);
  if (typeof seed === 'string') throw Error(seed);
  const old = seed.result;
  const next = {
    ...old,
    leakSamples: 1,
    coveredRatio: 0.83,
    verification: { ...old.verification!, covered: Math.floor(old.verification!.total * 0.83) }
  };
  expect(improvesWhite(next, old, 0.0002)).toBe(true);
  expect(improvesWhite(next, old, 0)).toBe(false);
  expect(improvesWhite({ ...next, spillSamples: 1 }, old, 0.0002)).toBe(false);
  expect(improvesWhite(old, next, 0.0002)).toBe(false);
});

it('prioritizes a large coarse gain only after successful black verification', () => {
  expect(shouldPreferCoarseSeed(false, true, 0.49, 0.92)).toBe(true);
  expect(shouldPreferCoarseSeed(false, true, 0.92, 0.97)).toBe(true);
  expect(shouldPreferCoarseSeed(false, true, 0.97, 0.98)).toBe(false);
  expect(shouldPreferCoarseSeed(false, true, 0.92, 0.89)).toBe(false);
  expect(shouldPreferCoarseSeed(false, false, 0.49, 0.92)).toBe(false);
  expect(shouldPreferCoarseSeed(true, true, 0.49, 0.92)).toBe(false);
  expect(shouldPreferCoarseSeed(false, true, undefined, 0.92)).toBe(false);
  expect(shouldPreferCoarseSeed(false, true, 0.49, undefined)).toBe(false);
});

it('queues only zero-ranked singleton coverage prunes and recomputes for a new verified layout', async () => {
  const { request, shape, m } = fixture(false);
  const a = place(m, { x: 0, y: 0 }, 0.1, 0.1, 0);
  const b = place(m, { x: 0, y: 0 }, 0.1, 0.1, 0);
  const c = place(m, { x: 0, y: 0 }, 0.1, 0.1, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const current = await verifier.check([a, b, c]);
  if (typeof current === 'string') throw Error(current);
  const rank = vi.fn((checked: typeof current) =>
    checked.stack.length === 3
      ? { soleSolid: Uint32Array.of(0, 1, 0), soleMask: Uint32Array.of(0, 0, 0) }
      : { soleSolid: Uint32Array.of(0, 0), soleMask: Uint32Array.of(0, 2) }
  );
  const prune = createCoveragePruner(rank);
  expect(prune(current)).toEqual([a, b]);
  expect(prune(current)).toEqual([b, c]);
  expect(prune(current)).toBeNull();
  expect(rank).toHaveBeenCalledTimes(1);
  // Ranking is a proposal, not proof: this translucent fixture can fail
  // the exact removal check. Test a new checked identity independently.
  const next = { ...current, stack: [a, b] };
  expect(prune(next)).toEqual([b]);
  expect(prune(next)).toBeNull();
  expect(rank).toHaveBeenCalledTimes(2);
});

it('grows a royal white sink from a verified user-scale seed without exceeding the cap or leak budget', async () => {
  const { createRoyalSinkPatch, improvesWhite } = await import('./whitePrecision');
  const fixture = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/royalPrecisionSeed.json', 'utf8'));
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(fixture, 'royal');
  const initial = await verifier.check(restoreSeedStack(fixture.decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  const search = createRoyalSinkPatch(shape, material, 16, 0, 0.05, 100, 0.0002, 3000);
  const cappedSearch = createRoyalSinkPatch(shape, material, 16, 0, 0.05, initial.stack.length + 3, 0.0002);
  expect(cappedSearch(initial.stack, 0)).toBeNull();
  let improved = false;
  for (let turn = 0; turn < 3 && !improved; turn++) {
    const trial = search(initial.stack, turn);
    if (!trial) continue;
    expect(trial.length).toBeLessThanOrEqual(100);
    expect(trial.slice(-initial.stack.length)).toEqual(initial.stack);
    expect(trial.slice(0, trial.length - initial.stack.length).every(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) >= 0.05)).toBe(true);
    const exact = await verifier.check(trial, initial);
    if (typeof exact === 'string' || !improvesWhite(exact.result, initial.result, 0.0002)) continue;
    expect(exact.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio);
    expect(exact.result.spillSamples).toBe(0);
    improved = true;
  }
  expect(improved).toBe(true);
}, 15000);

it('tries a two-to-one band trade then single trades without exceeding the cap or dropping mask-critical layers', async () => {
  const { request, shape, m } = fixture(false);
  const stack = [0, 1, 2, 3].map(x => place(m, { x, y: 0 }, 0.1, 0.1, 0));
  const patch = place(m, { x: 0, y: 1 }, 0.1, 0.1, 0);
  const verifier = createVerifier(request, shape, 128, [m]);
  const current = await verifier.check(stack);
  if (typeof current === 'string') throw Error(current);
  const rank = vi.fn(() => ({ soleSolid: Uint32Array.of(1, 2, 3, 0), soleMask: Uint32Array.of(0, 0, 0, 1) }));
  const plan = vi.fn((base: typeof stack, _cells: Uint8Array, _seed: number, cap: number) => {
    expect(cap).toBe(5);
    return [patch, ...base];
  });
  const replace = createCoverageBandReplacement(rank, plan);
  const cells = new Uint8Array(0);
  expect(replace(current, cells)).toEqual([patch, stack[2], stack[3]]);
  expect(replace(current, cells)).toEqual([patch, stack[1], stack[2], stack[3]]);
  expect(replace(current, cells)).toEqual([patch, stack[0], stack[2], stack[3]]);
  expect(replace(current, cells)).toEqual([patch, stack[0], stack[1], stack[3]]);
  expect(replace(current, cells)).toBeNull();
  expect(rank).toHaveBeenCalledTimes(1);
  expect(plan).toHaveBeenCalledTimes(2);
});

async function createWhiteFixtureVerifier(data: Pick<FillRequest, 'draft' | 'options'>, camp: 'third' | 'royal' = 'third') {
  const parts = filterPartOptionsByCamp('deco', camp);
  const request: FillRequest = {
    draft: data.draft,
    options: data.options,
    whiteCamp: camp,
    parts,
    atlas: decodePngFile('public/assets/gaf/decorations.png')
  };
  const shape = analyzeShape(request.draft, 60);
  const part = parts.find(p => p.code === (camp === 'third' ? 'third_deco_45' : 'royal_deco_47'));
  if (!shape || !part) throw Error('missing seed geometry');
  const material = describeMaterial(part, request, 0);
  if (!material) throw Error('missing seed material');
  await ensureBlackFillWasm();
  return { request, shape, material, verifier: createVerifier(request, shape, 128, [material], async () => {}) };
}

it('refines a real Third white run and exchanges redundant layers for an existing clean lip', async () => {
  const { createWhiteRunRefinement, createWhiteFringeExchange, improvesWhite } = await import('./whitePrecision');
  const { noExtraArtifacts } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhitePrecisionSeed.json', 'utf8'));
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  const original = await verifier.checkSeed(restoreSeedStack(data.runSeed, [material], request));
  if (typeof original === 'string') throw Error(original);
  const refine = createWhiteRunRefinement(shape, true, 16, 36, 0.05);
  let accepted = false;
  for (let n = 0; n < 12 && !accepted; n++) {
    const trial = refine(original);
    if (!trial) continue;
    expect(trial.length).toBe(original.stack.length);
    const next = await verifier.check(trial, original);
    accepted =
      typeof next !== 'string' &&
      improvesWhite(next.result, original.result, 0.0002) &&
      noExtraArtifacts(original.result, next.result) &&
      next.result.leakSamples < original.result.leakSamples;
  }
  expect(accepted).toBe(true);
  const second = await verifier.checkSeed(restoreSeedStack(data.exchangeSeed, [material], request));
  if (typeof second === 'string') throw Error(second);
  const exchange = createWhiteFringeExchange(verifier.grid, 16, verifier.rankRedundancy);
  const cells = verifier.mask(second);
  accepted = false;
  for (let n = 0; n < 12 && !accepted; n++) {
    const trial = exchange(second, cells);
    if (!trial) continue;
    expect(trial.length).toBeLessThanOrEqual(second.stack.length);
    const next = await verifier.check(trial, second);
    accepted =
      typeof next !== 'string' &&
      improvesWhite(next.result, second.result, 0.0002) &&
      noExtraArtifacts(second.result, next.result) &&
      next.result.leakSamples < second.result.leakSamples;
  }
  expect(accepted).toBe(true);
}, 30000);

it('grows a coupled Third white band from a real clean sink without leaking or exceeding the budget', async () => {
  const { createDirectedWhiteGrowth, improvesWhite } = await import('./whitePrecision');
  const { noExtraArtifacts } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteGrowthSeed.json', 'utf8'));
  const { request, shape, material: m, verifier } = await createWhiteFixtureVerifier(data);
  const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [m], request));
  if (typeof initial === 'string') throw Error(initial);
  const blocked = createDirectedWhiteGrowth(shape, m, 16, 36, 0.05, initial.stack.length + 8, 0.0002, 3000);
  expect(blocked(initial.stack, 0)).toBeNull();
  const grow = createDirectedWhiteGrowth(shape, m, 16, 36, 0.05, 500, 0.0002, 3000);
  const trial = grow(initial.stack, 0);
  if (!trial) throw Error('no directed band');
  const next = await verifier.check(trial, initial);
  if (typeof next === 'string') throw Error(next);
  expect(improvesWhite(next.result, initial.result, 0.0002)).toBe(true);
  expect(noExtraArtifacts(initial.result, next.result)).toBe(true);
  expect(next.result.leakSamples).toBeLessThan(initial.result.leakSamples);
  expect(next.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.01);
  expect(next.stack.length).toBeLessThanOrEqual(initial.stack.length + 32);
}, 30000);

it('cleans existing Third white leakage while extending a rectangular sink', async () => {
  const { createDirectedWhiteGrowth, improvesWhite } = await import('./whitePrecision');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteCleanupSeed.json', 'utf8'));
  const { request, shape, material: m, verifier } = await createWhiteFixtureVerifier(data);
  const grow = createDirectedWhiteGrowth(shape, m, 16, 36, 0.05, 500, 0.0002, 3000);
  for (const seed of data.seeds) {
    const initial = await verifier.checkSeed(restoreSeedStack(seed, [m], request));
    if (typeof initial === 'string') throw Error(initial);
    expect(initial.result.leakRatio).toBeGreaterThan(0.0002);
    const trial = grow(initial.stack, 0, true);
    if (!trial) throw Error('no cleanup band');
    const next = await verifier.check(trial, initial);
    if (typeof next === 'string') throw Error(next);
    expect(improvesWhite(next.result, initial.result, 0.0002)).toBe(true);
    expect(noExtraArtifacts(initial.result, next.result)).toBe(true);
    expect(visibleCount(next.result)).toBeLessThan(visibleCount(initial.result));
    expect(next.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.03);
    expect(next.result.leakRatio).toBeLessThanOrEqual(0.0002);
    expect(next.stack.length).toBeLessThanOrEqual(initial.stack.length + 64);
  }
}, 30000);

it('grows broad Royal white bands without extra artifact pixels or exceeding a finite budget', async () => {
  const { createRoyalDirectedWhiteGrowth, improvesWhite } = await import('./whitePrecision');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const cases = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/royalWhiteGrowthSeed.json', 'utf8'));
  for (const data of cases) {
    const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data, 'royal');
    const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
    if (typeof initial === 'string') throw Error(initial);
    const blocked = createRoyalDirectedWhiteGrowth(shape, material, 16, 0, 0.05, initial.stack.length + 31, 0.0002, 3000);
    expect(blocked(initial.stack, data.turn)).toBeNull();
    const cap = initial.stack.length + (data.turn === 1 ? 64 : 32);
    const grow = createRoyalDirectedWhiteGrowth(shape, material, 16, 0, 0.05, cap, 0.0002, 3000);
    const trial = grow(initial.stack, data.turn);
    if (!trial) throw Error('no Royal growth band');
    expect(trial.length).toBeLessThanOrEqual(cap);
    expect(trial.slice(-initial.stack.length)).toEqual(initial.stack);
    const next = await verifier.check(trial, initial);
    if (typeof next === 'string') throw Error(next);
    expect(improvesWhite(next.result, initial.result, 0.0002)).toBe(true);
    expect(noExtraArtifacts(initial.result, next.result)).toBe(true);
    expect(visibleCount(next.result)).toBeLessThanOrEqual(visibleCount(initial.result));
    expect(next.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.02);
  }
}, 60000);

it('batch-prunes weak overlapping Royal white strokes with exact solid and leak pixel protection', async () => {
  const { createWeakWhitePruner } = await import('./compaction');
  const { preservesWhiteCells } = await import('./precision');
  const { noExtraArtifacts } = await import('./qualityValidator');
  const cases = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/royalWhitePruneSeed.json', 'utf8'));
  for (const data of cases) {
    const { request, material, verifier } = await createWhiteFixtureVerifier(data, 'royal');
    const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
    if (typeof initial === 'string') throw Error(initial);
    const rank = vi.fn(verifier.rankRedundancy);
    const prune = createWeakWhitePruner(rank);
    const trial = prune(initial);
    if (!trial) throw Error('no weak white batch');
    expect(trial.length).toBeLessThanOrEqual(initial.stack.length - 4);
    expect(prune(initial)).toBeNull();
    expect(rank).toHaveBeenCalledTimes(1);
    const after = await verifier.check(trial, initial, true, initial.result.verification?.covered);
    if (typeof after === 'string') throw Error(after);
    expect(noExtraArtifacts(initial.result, after.result)).toBe(true);
    expect(preservesWhiteCells(initial, after)).toBe(true);
    const tileIndex = initial.tiles.findIndex(t => t.cells.includes(2));
    const tile = initial.tiles[tileIndex];
    const cells = tile.cells.slice();
    cells[cells.indexOf(2)] = 1;
    const altered = { ...initial, tiles: initial.tiles.map((t, i) => (i === tileIndex ? { ...t, cells } : t)) };
    expect(preservesWhiteCells(initial, altered)).toBe(false);
    const exposedIndex = tile.cells.indexOf(1);
    if (exposedIndex >= 0) {
      const leaked = tile.cells.slice();
      leaked[exposedIndex] = 4;
      expect(
        preservesWhiteCells(initial, {
          ...initial,
          tiles: initial.tiles.map((t, i) => (i === tileIndex ? { ...t, cells: leaked } : t))
        })
      ).toBe(false);
    }
  }
}, 60000);

it('ranks dirty concave Third growth without accepting additional exact artifacts', async () => {
  const { createDirectedWhiteGrowth, improvesWhite } = await import('./whitePrecision');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteConcaveCleanupSeed.json', 'utf8'));
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  const initial = await verifier.checkSeed(restoreSeedStack(data.growthSeed, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.result.leakRatio).toBeGreaterThan(0.0002);
  const blocked = createDirectedWhiteGrowth(shape, material, 16, 36, 0.05, initial.stack.length + 15, 0.0002, 3000);
  expect(blocked(initial.stack, 0, true, true)).toBeNull();
  const grow = createDirectedWhiteGrowth(shape, material, 16, 36, 0.05, 300, 0.0002, 3000);
  const trial = grow(initial.stack, 0, true, true);
  if (!trial) throw Error('missing ranked cleanup proposal');
  expect(trial.length).toBeLessThanOrEqual(300);
  expect(trial.every(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) >= 0.05)).toBe(true);
  const next = await verifier.check(trial, initial);
  if (typeof next === 'string') throw Error(next);
  expect(improvesWhite(next.result, initial.result, 0.0002)).toBe(true);
  expect(noExtraArtifacts(initial.result, next.result)).toBe(true);
  expect(visibleCount(next.result)).toBeLessThan(visibleCount(initial.result));
  expect(next.result.leakSamples).toBeLessThan(initial.result.leakSamples - 2000);
  expect(next.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.03);
}, 30000);

it('retries ranked fringe subsets with strict exact leak reduction and a hard layer cap', async () => {
  const { createWhiteFringeBatch, improvesWhite } = await import('./whitePrecision');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteConcaveCleanupSeed.json', 'utf8'));
  const { request, material, verifier } = await createWhiteFixtureVerifier(data);
  for (const seed of data.fringeSeeds) {
    const initial = await verifier.checkSeed(restoreSeedStack(seed, [material], request));
    if (typeof initial === 'string') throw Error(initial);
    const cells = verifier.mask(initial);
    const batch = createWhiteFringeBatch(verifier.grid, 16);
    expect(batch(initial, cells, 3)).toBeNull();
    let accepted = false;
    for (let attempt = 0; attempt < 4 && !accepted; attempt++) {
      const trial = batch(initial, cells, 300 - initial.stack.length);
      if (!trial) continue;
      expect(trial.length).toBeLessThanOrEqual(300);
      expect(trial.every(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) >= 0.05)).toBe(true);
      const next = await verifier.check(trial, initial);
      accepted =
        typeof next !== 'string' &&
        improvesWhite(next.result, initial.result, 0.0002) &&
        noExtraArtifacts(initial.result, next.result) &&
        visibleCount(next.result) < visibleCount(initial.result) &&
        next.result.leakSamples < initial.result.leakSamples - 1000 &&
        next.result.coveredRatio >= initial.result.coveredRatio;
    }
    expect(accepted).toBe(true);
  }
}, 30000);

it('removes a bounded batch of zero-unique Third White compact layers without changing verified pixels', async () => {
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const { preservesWhiteCells } = await import('./precision');
  const cases = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteCompactBatchSeed.json', 'utf8'));
  for (const data of cases) {
    const { request, material, verifier } = await createWhiteFixtureVerifier(data);
    const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
    if (typeof initial === 'string') throw Error(initial);
    const rank = vi.fn(verifier.rankRedundancy);
    const prune = createCoveragePruner(rank, 4);
    const trial = prune(initial);
    if (!trial) throw Error('missing zero-unique compact batch');
    expect(trial.length).toBe(initial.stack.length - 4);
    const after = await verifier.check(trial, initial, true, initial.result.verification?.covered);
    if (typeof after === 'string') throw Error(after);
    expect(after.result.verification?.covered).toBe(initial.result.verification?.covered);
    expect(after.result.leakSamples).toBe(initial.result.leakSamples);
    expect(noExtraArtifacts(initial.result, after.result)).toBe(true);
    expect(visibleCount(after.result)).toBe(visibleCount(initial.result));
    expect(preservesWhiteCells(initial, after)).toBe(true);
    const fallback = prune(initial);
    if (fallback) expect(fallback.length).toBeGreaterThanOrEqual(initial.stack.length - 4);
    expect(rank).toHaveBeenCalledTimes(1);
  }
}, 60000);

it('refines only affected exact tiles and removes eight Third White layers without changing any verified pixel', async () => {
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const { preservesWhiteCells } = await import('./precision');
  const cases = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteCompactBatchSeed.json', 'utf8'));
  const data = cases.find((item: { decorations: unknown[] }) => item.decorations.length === 365);
  if (!data) throw Error('missing clean angled compact fixture');
  const { request, material, verifier } = await createWhiteFixtureVerifier(data);
  const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  const rank = vi.fn(verifier.rankRedundancy);
  const exactRank = vi.fn(verifier.rankCandidateRedundancy);
  const prune = createFineCoveragePruner(rank, exactRank);
  const trial = prune(initial);
  if (!trial) throw Error('missing fine-ranked zero-unique batch');
  expect(initial.stack).toHaveLength(365);
  expect(trial).toHaveLength(357);
  expect(rank).toHaveBeenCalledTimes(1);
  expect(exactRank).toHaveBeenCalledTimes(1);
  expect(exactRank.mock.calls[0][1]).toHaveLength(15);
  const after = await verifier.check(trial, initial, true, initial.result.verification?.covered);
  if (typeof after === 'string') throw Error(after);
  expect(after.result.verification?.covered).toBe(initial.result.verification?.covered);
  expect(after.result.leakSamples).toBe(0);
  expect(noExtraArtifacts(initial.result, after.result)).toBe(true);
  expect(visibleCount(after.result)).toBe(0);
  expect(preservesWhiteCells(initial, after)).toBe(true);
  expect(prune(initial)).toBeNull();
  expect(exactRank).toHaveBeenCalledTimes(1);
  const oversizedRank = () => ({
    soleSolid: new Uint32Array(initial.stack.length),
    soleMask: new Uint32Array(initial.stack.length)
  });
  expect(createFineCoveragePruner(oversizedRank, exactRank)(initial)).toBeNull();
  expect(exactRank).toHaveBeenCalledTimes(1);
  expect(verifier.rankCandidateRedundancy(initial, [-1])).toBeNull();
  expect(
    verifier.rankCandidateRedundancy(
      initial,
      Array.from({ length: 17 }, (_, i) => i)
    )
  ).toBeNull();
}, 60000);

it('retries one ranked Third white band after an exact rejection without increasing artifacts', async () => {
  const { createDirectedWhiteGrowth, improvesWhite } = await import('./whitePrecision');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteGrowthSeed.json', 'utf8'));
  const rows: [number, number, number, number, number][] = JSON.parse(
    readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteDenseRetrySeed.json', 'utf8')
  );
  const decorations = rows.map(([x, y, scaleX, scaleY, rotation], i) => ({
    ...data.decorations[0],
    id: `third-dense-retry-${i}`,
    x,
    y,
    scaleX,
    scaleY,
    rotation
  }));
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  const initial = await verifier.checkSeed(restoreSeedStack(decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.result.leakSamples).toBe(0);
  expect(initial.result.coveredRatio).toBeGreaterThan(0.6);
  const grow = createDirectedWhiteGrowth(shape, material, 16, 36, 0.05, 500, 0.0002, 3000);
  const primary = grow(initial.stack, 0, false, false, true);
  if (!primary) throw Error('missing primary');
  const rejected = await verifier.check(primary, initial);
  expect(typeof rejected === 'string' || !noExtraArtifacts(initial.result, rejected.result)).toBe(true);
  expect(grow.retry(initial.stack.slice(), primary)).toBeNull();
  const fallback = grow.retry(initial.stack, primary);
  if (!fallback) throw Error('missing ranked alternate');
  expect(fallback.length).toBeLessThan(primary.length);
  expect(grow.retry(initial.stack, primary)).toBeNull();
  const verified = await verifier.check(fallback, initial);
  if (typeof verified === 'string') throw Error(verified);
  expect(improvesWhite(verified.result, initial.result, 0.0002)).toBe(true);
  expect(noExtraArtifacts(initial.result, verified.result)).toBe(true);
  expect(visibleCount(verified.result)).toBe(0);
  expect(verified.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.008);
  expect(verified.stack.length).toBeLessThanOrEqual(500);
}, 120000);

it('registers the real target polygon before refitting a Black compact neighborhood', async () => {
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const { resolveEffectiveMinScale } = await import('./reachability');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdBlackHighBudgetSeed.json', 'utf8'));
  const request: FillRequest = {
    draft: data.draft,
    options: data.options,
    atlas: decodePngFile('public/assets/gaf/decorations.png'),
    parts: filterPartOptionsByCamp('deco', 'third')
  };
  const shape = analyzeShape(request.draft, 60);
  if (!shape) throw Error('missing seed geometry');
  await ensureBlackFillWasm();
  const pool = await materials(request, () => undefined);
  const verifier = createVerifier(request, shape, 128, pool, async () => {});
  const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, pool, request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.stack).toHaveLength(64);
  const result = await runShrinkOptimizeHeal({
    best: initial,
    fineShape: await buildFineOptShape(request, shape, 128),
    shape,
    pool,
    verifier,
    white: false,
    threshold: request.options.blackThreshold,
    minScale: resolveEffectiveMinScale(request.options.minDecoScale, shape.extent),
    maxLeakRatio: 0,
    compactMaxDropRatio: 0,
    compactFloor: { cells: initial.result.verification?.covered, ratio: initial.result.coveredRatio },
    round: 1,
    rankRedundancy: verifier.rankRedundancy
  });
  if (!result) throw Error('missing verified neighborhood refit');
  expect(result.stack).toHaveLength(63);
  expect(result.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.0005);
  expect(noExtraArtifacts(initial.result, result.result)).toBe(true);
  expect(visibleCount(result.result)).toBeLessThanOrEqual(visibleCount(initial.result));
}, 60000);

it('fits overlapping Royal compact neighbors without sacrificing exact coverage or increasing artifacts', async () => {
  const { preferRoyalCompactAffinity } = await import('./cleanRebuild');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const { resolveEffectiveMinScale } = await import('./reachability');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/royalBlackCompactAffinitySeed.json', 'utf8'));
  const request: FillRequest = {
    draft: data.draft,
    options: data.options,
    atlas: decodePngFile('public/assets/gaf/decorations.png'),
    parts: filterPartOptionsByCamp('deco', 'royal')
  };
  const shape = analyzeShape(request.draft, 60);
  if (!shape) throw Error('missing Royal seed geometry');
  await ensureBlackFillWasm();
  const pool = await materials(request, () => undefined);
  const verifier = createVerifier(request, shape, 128, pool, async () => {});
  const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, pool, request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.stack).toHaveLength(100);
  expect(preferRoyalCompactAffinity(initial, 0)).toBe(true);
  expect(preferRoyalCompactAffinity(initial, 0.005)).toBe(false);
  expect(preferRoyalCompactAffinity({ ...initial, stack: initial.stack.slice(0, 79) }, 0)).toBe(false);
  expect(preferRoyalCompactAffinity({ ...initial, result: { ...initial.result, coveredRatio: 0.97 } }, 0)).toBe(false);
  expect(preferRoyalCompactAffinity({ ...initial, result: { ...initial.result, coveredRatio: 0.89 } }, 0)).toBe(false);
  const other = {
    ...initial.stack[0],
    m: { ...initial.stack[0].m, part: { ...initial.stack[0].m.part, code: 'third_deco_40' } }
  };
  expect(preferRoyalCompactAffinity({ ...initial, stack: [other, ...initial.stack.slice(1)] }, 0)).toBe(false);
  const result = await runShrinkOptimizeHeal({
    best: initial,
    fineShape: await buildFineOptShape(request, shape, 128),
    shape,
    pool,
    verifier,
    white: false,
    threshold: request.options.blackThreshold,
    minScale: resolveEffectiveMinScale(request.options.minDecoScale, shape.extent),
    maxLeakRatio: 0,
    compactMaxDropRatio: 0,
    compactFloor: { cells: initial.result.verification?.covered, ratio: initial.result.coveredRatio },
    round: 1,
    rankRedundancy: verifier.rankRedundancy
  });
  if (!result) throw Error('missing verified Royal neighbor refit');
  expect(result.stack).toHaveLength(99);
  expect(result.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.001);
  expect(noExtraArtifacts(initial.result, result.result)).toBe(true);
  expect(visibleCount(result.result)).toBeLessThanOrEqual(visibleCount(initial.result));
}, 60000);

it('removes fully occluded Royal layers missed by the coarse solid-owner rank without losing any white pixel', async () => {
  const { createWhiteOpacityPruner } = await import('./whiteBudget');
  const { preservesWhiteCells } = await import('./precision');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/royalWhiteOpacityPruneSeed.json', 'utf8'));
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data, 'royal');
  const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.stack).toHaveLength(217);
  const report = verifier.rankRedundancy(initial);
  const prune = createWhiteOpacityPruner(shape.grid, () => report);
  const trial = prune(initial);
  if (!trial) throw Error('missing occluded Royal layer group');
  expect(trial).toHaveLength(209);
  const removed = initial.stack.map((p, i) => (trial.includes(p) ? -1 : i)).filter(i => i >= 0);
  expect(removed.every(i => report.soleSolid[i] > 0 && report.soleMask[i] === 0)).toBe(true);
  const after = await verifier.check(trial, initial, true, initial.result.verification?.covered);
  if (typeof after === 'string') throw Error(after);
  expect(preservesWhiteCells(initial, after)).toBe(true);
  expect(noExtraArtifacts(initial.result, after.result)).toBe(true);
  expect(visibleCount(after.result)).toBeLessThanOrEqual(visibleCount(initial.result));
  expect(after.result.coveredRatio).toBeGreaterThanOrEqual(initial.result.coveredRatio);
  const ordinary = createWhiteOpacityPruner(shape.grid, () => ({
    soleSolid: new Uint32Array(initial.stack.length),
    soleMask: new Uint32Array(initial.stack.length)
  }));
  expect(ordinary(initial)).toBeNull();
}, 60000);

it('reallocates hidden Royal white layers into a new gap without publishing a larger or lower-quality layout', async () => {
  const { createRoyalWhiteReallocation } = await import('./whitePrecision');
  const { createWhiteOpacityPruner } = await import('./whiteBudget');
  const { preservesWhiteCells } = await import('./precision');
  const { noExtraArtifacts, visibleCount } = await import('./qualityValidator');
  const { resolveEffectiveMinScale } = await import('./reachability');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/royalWhiteOpacityPruneSeed.json', 'utf8'));
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data, 'royal');
  const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.stack).toHaveLength(217);
  expect(initial.result.leakSamples).toBe(0);
  const reallocate = createRoyalWhiteReallocation(
    shape,
    material,
    16,
    0,
    resolveEffectiveMinScale(request.options.minDecoScale, shape.extent),
    initial.stack.length
  );
  const trial = reallocate(initial);
  if (!trial) throw Error('missing atomic reallocation trial');
  expect(trial.length).toBeLessThanOrEqual(initial.stack.length);
  expect(initial.stack).toHaveLength(217);
  const result = await verifier.check(trial, initial);
  if (typeof result === 'string') throw Error(result);
  expect(result.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.01);
  expect(preservesWhiteCells(initial, result)).toBe(true);
  expect(noExtraArtifacts(initial.result, result.result)).toBe(true);
  expect(visibleCount(result.result)).toBe(0);
  expect(result.result.spillSamples).toBe(0);
  expect(createWhiteOpacityPruner(shape.grid, undefined, 999)(initial)).toBeNull();
}, 90000);

it('constructs a tighter Third seed for a strict small pocket without exceeding a finite cap', async () => {
  const { shouldUseTightThirdSeed } = await import('./whiteFillGeometry');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/strictThirdWhitePocketSeed.json', 'utf8'));
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  expect(shouldUseTightThirdSeed(shape, 4, true)).toBe(true);
  expect(shouldUseTightThirdSeed(shape, 16, true)).toBe(false);
  expect(shouldUseTightThirdSeed(shape, 4, false)).toBe(false);
  expect(shouldUseTightThirdSeed({ ...shape, radius: shape.extent }, 4, true)).toBe(false);
  request.mode = 'search';
  request.options = { ...request.options, preferredLayerCount: 160, maxLayerCount: 160, passes: 1 };
  let stop = false;
  const result = await solveWhiteFill(request, {
    stop: () => stop,
    onProgress: p => {
      if (p.best && p.best.coveredRatio >= 0.06 && p.best.leakRatio <= 0.0001) stop = true;
    }
  });
  if (!result) throw Error('missing tight pocket seed');
  expect(result.decorations.length).toBeLessThanOrEqual(160);
  const checked = await verifier.checkSeed(restoreSeedStack(result.decorations, [material], request));
  if (typeof checked === 'string') throw Error(checked);
  expect(checked.result.coveredRatio).toBeGreaterThan(0.05);
  expect(checked.result.leakRatio).toBeLessThanOrEqual(0.0001);
  expect(checked.result.spillSamples).toBe(0);
}, 60000);

it('extends an angular Third pocket from zero within the finite layer cap and exact white tolerance', async () => {
  const { hasNarrowWhitePocket } = await import('./whiteFill');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/strictThirdWhitePocketSeed.json', 'utf8'));
  data.options = { ...data.options, preferredLayerCount: 604, maxLayerCount: 604, passes: 1 };
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  expect(hasNarrowWhitePocket(shape, 1.5)).toBe(true);
  expect(
    hasNarrowWhitePocket(
      {
        radius: 2,
        dump: [
          { x: -2, y: -2 },
          { x: 2, y: -2 },
          { x: 2, y: 2 },
          { x: -2, y: 2 }
        ]
      },
      1.5
    )
  ).toBe(false);
  request.mode = 'search';
  let stop = false;
  const result = await solveWhiteFill(request, {
    stop: () => stop,
    onProgress: p => {
      if (p.best && p.best.coveredRatio >= 0.52 && p.best.leakRatio <= 0.0001) stop = true;
    }
  });
  if (!result) throw Error('missing angular seed extension');
  expect(result.decorations.length).toBeLessThanOrEqual(604);
  const checked = await verifier.checkSeed(restoreSeedStack(result.decorations, [material], request));
  if (typeof checked === 'string') throw Error(checked);
  expect(checked.result.verification?.scale).toBe(8);
  expect(checked.result.coveredRatio).toBeGreaterThan(0.5);
  expect(checked.result.leakRatio).toBeLessThanOrEqual(0.0001);
  expect(checked.result.spillSamples).toBe(0);
}, 90000);

it('removes three consecutive zero-ranked Third layers without changing a prior white pixel', async () => {
  const { pruneZeroCoverageRun } = await import('./compaction');
  const { preservesWhiteCells } = await import('./precision');
  const { noExtraArtifacts } = await import('./qualityValidator');
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/strictThirdWhitePocketSeed.json', 'utf8'));
  const { request, material, verifier } = await createWhiteFixtureVerifier(data);
  const before = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
  if (typeof before === 'string') throw Error(before);
  const rank = verifier.rankRedundancy(before);
  const trial = pruneZeroCoverageRun(before, rank);
  if (!trial) throw Error('missing zero-ranked run');
  expect(before.stack).toHaveLength(220);
  expect(trial).toHaveLength(217);
  expect(pruneZeroCoverageRun(before, { soleSolid: new Uint32Array(220).fill(1), soleMask: new Uint32Array(220) })).toBeNull();
  const after = await verifier.check(trial, before, true, before.result.verification?.covered);
  if (typeof after === 'string') throw Error(after);
  expect(after.result.coveredRatio).toBeGreaterThanOrEqual(before.result.coveredRatio);
  expect(after.result.leakSamples).toBeLessThan(before.result.leakSamples);
  expect(preservesWhiteCells(before, after)).toBe(true);
  expect(noExtraArtifacts(before.result, after.result)).toBe(true);
}, 60000);

it('ranks newly prepended layers on intersecting tiles with exactly the same prefix counts', async () => {
  await ensureBlackFillWasm();
  const { request, shape, m } = fixture(false);
  const buried = place(m, { x: -3, y: -3 }, 0.06, 0.06, 0);
  const host = place(m, { x: -3, y: -3 }, 0.16, 0.16, 0);
  const other = place(m, { x: 3, y: 3 }, 0.12, 0.12, 0);
  const verifier = createVerifier(request, shape, 32, [m]);
  const checked = await verifier.check([buried, host, other]);
  if (typeof checked === 'string') throw Error(checked);
  const full = verifier.rankRedundancy(checked);
  const prefix = verifier.rankRedundancy(checked, 2);
  expect(prefix.gridScale).toBe(2);
  expect(prefix.soleSolid.slice(0, 2)).toEqual(full.soleSolid.slice(0, 2));
  expect(prefix.soleMask.slice(0, 2)).toEqual(full.soleMask.slice(0, 2));
  expect(full.soleSolid[2]).toBeGreaterThan(0);
  expect(prefix.soleSolid[2]).toBe(0);
}, 20000);

function strictThirdWhiteRows(rowsFile: string, cap: number) {
  const data = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/strictThirdWhitePocketSeed.json', 'utf8'));
  const rows: [number, number, number, number, number][] = JSON.parse(readFileSync(`src/lib/conversion/black-fill-v2/fixtures/${rowsFile}`, 'utf8'));
  const decorations = rows.map(([x, y, scaleX, scaleY, rotation], i) => ({
    ...data.decorations[0],
    id: `third-tight-growth-${i}`,
    x,
    y,
    scaleX,
    scaleY,
    rotation
  }));
  data.options = { ...data.options, preferredLayerCount: cap, maxLayerCount: cap };
  return { data, decorations };
}

it('removes hidden Third 45 layers without deleting their last visible cover', async () => {
  const { pruneThird } = await import('./thirdPrune');
  const { m } = fixture(true);
  const material = { ...m, part: { ...m.part, code: 'third_deco_45' } };
  const pose = place(material, { x: 2, y: 2 }, 0.1, 0.1, 0);
  const grid = { x: 1.5, y: 1.5, step: 0.1, width: 10, height: 10, zone: new Uint8Array(100).fill(1), total: 100 };
  const layers = [pose, { ...pose }, { ...pose }];
  expect(await pruneThird(layers, grid, async () => false)).toBeNull();
  expect(await pruneThird([{ ...pose, m }], grid, async () => true)).toBeNull();
  const kept = await pruneThird(layers, grid, async () => true);
  expect(kept).toEqual([pose]);
  expect(layers).toHaveLength(3);
  expect(composite(kept!, grid)).toEqual(composite(layers, grid));
  expect(await pruneThird(kept!, grid, async () => true)).toBeNull();
});

it('shortens only verified Third tails and rejects new colour or a sub-99% result', async () => {
  const { shortenThirdWave } = await import('./thirdPrune');
  const { request, shape, m } = fixture(true);
  const material = { ...m, part: { ...m.part, code: 'third_deco_45' } };
  const pose = place(material, { x: 2, y: 2 }, 0.1, 0.1, 0);
  const base = await createVerifier(request, shape).check([pose]);
  if (typeof base === 'string') throw Error(base);
  const make = (n: number, covered: number, leaks = 0) => ({
    ...base,
    stack: Array(n).fill(pose),
    result: {
      ...base.result,
      leakSamples: leaks,
      coveredRatio: covered / 1000,
      verification: { scale: 8 as const, total: 1000, covered }
    }
  });
  const check = vi.fn(async (s: typeof base.stack) => make(s.length, s.length < 12 ? 989 : 990, s.length === 12 ? 1 : 0));
  const start = make(16, 999);
  expect(await shortenThirdWave(start, { check }, async () => false)).toBe(start);
  expect(check).not.toHaveBeenCalled();
  const best = await shortenThirdWave(start, { check }, async () => true);
  expect(best.stack).toHaveLength(13);
  expect(best.result.coveredRatio).toBe(0.99);
  expect(best.result.leakSamples).toBe(0);
  expect((await shortenThirdWave(make(8, 999), { check }, async () => true)).stack).toHaveLength(8);
});

it('builds an interruptible Third 45 wave within the available layer budget', async () => {
  const { growThirdWave } = await import('./thirdWave');
  const { data, decorations } = strictThirdWhiteRows('strictThirdWhiteBoundaryRows.json', 900);
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  const stack = restoreSeedStack(decorations, [material], request);
  const initial = stack.slice();
  const stop = vi.fn(async () => false);
  expect(await growThirdWave(shape, verifier.grid, material, stack, 0.05, 900, stop)).toBeNull();
  expect(stop).toHaveBeenCalledOnce();
  const trial = await growThirdWave(shape, verifier.grid, material, stack, 0.05, stack.length + 4, async () => true);
  expect(stack).toEqual(initial);
  expect(trial).toHaveLength(stack.length + 4);
  expect(trial!.slice(4)).toEqual(initial);
  expect(trial!.slice(0, 4).every(p => p.m.part.code === 'third_deco_45' && p.sx >= 0.05 && p.sy >= 0.05)).toBe(true);
  const checked = await verifier.check(trial!);
  if (typeof checked === 'string') throw Error(checked);
  expect(checked.result.spillSamples).toBe(0);
}, 120000);

it('extends Third 45 along the live white frontier without adding artifacts', async () => {
  const { createThirdFrontier } = await import('./thirdFrontier');
  const { noExtraArtifacts } = await import('./qualityValidator');
  const { resolveMaxOutsideCyan } = await import('./whiteFillGeometry');
  const { data, decorations } = strictThirdWhiteRows('strictThirdWhiteBoundaryRows.json', 900);
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  const initial = await verifier.checkSeed(restoreSeedStack(decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  const grow = createThirdFrontier(shape, verifier.grid, 4, resolveMaxOutsideCyan(4, true), 900);
  const mask = verifier.mask(initial);
  for (let i = 0; i < 8; i++) {
    const trial = grow(initial, mask);
    if (!trial) continue;
    expect(trial.every(p => p.m.part.code === 'third_deco_45')).toBe(true);
    expect(trial.length).toBeLessThanOrEqual(900);
    const result = await verifier.check(trial, initial, false, undefined, true);
    if (typeof result !== 'string' && noExtraArtifacts(initial.result, result.result) && result.result.coveredRatio > initial.result.coveredRatio) return;
  }
  throw Error('No clean frontier growth');
}, 120000);

it('steers new white rim layers into exposed boundary gaps without additional artifacts', async () => {
  const { createWhiteBoundaryGrowth } = await import('./whiteBoundaryGrowth');
  const { noExtraArtifacts } = await import('./qualityValidator');
  const { resolveMaxOutsideCyan } = await import('./whiteFillGeometry');
  const { data, decorations } = strictThirdWhiteRows('strictThirdWhiteBoundaryRows.json', 900);
  const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
  const initial = await verifier.checkSeed(restoreSeedStack(decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.stack).toHaveLength(736);
  const grow = createWhiteBoundaryGrowth(shape, material, 4, resolveMaxOutsideCyan(4, true), 0.05, 900, 0.0001);
  let accepted = false;
  for (let i = 0; i < 3 && !accepted; i++) {
    const trial = grow(initial);
    if (!trial) break;
    expect(trial.length).toBeLessThanOrEqual(900);
    expect(trial.length).toBeGreaterThan(initial.stack.length);
    const result = await verifier.check(trial, initial, false, undefined, true);
    if (typeof result === 'string') continue;
    accepted = noExtraArtifacts(initial.result, result.result) && result.result.coveredRatio > initial.result.coveredRatio + 0.001;
  }
  expect(accepted).toBe(true);
}, 120000);

it('rejects extra white artifacts early without changing valid exact tile results', async () => {
  const { noExtraArtifacts } = await import('./qualityValidator');
  const { data, decorations } = strictThirdWhiteRows('strictThirdWhiteGrowthRows.json', 604);
  const { request, material, verifier } = await createWhiteFixtureVerifier(data);
  const initial = await verifier.checkSeed(restoreSeedStack(data.decorations, [material], request));
  if (typeof initial === 'string') throw Error(initial);
  const larger = restoreSeedStack(decorations, [material], request);
  let start = performance.now();
  const ordinary = await verifier.check(larger, initial);
  const ordinaryMs = performance.now() - start;
  if (typeof ordinary === 'string') throw Error(ordinary);
  expect(ordinary.result.leakSamples).toBeGreaterThan(initial.result.leakSamples);
  expect(noExtraArtifacts(initial.result, ordinary.result)).toBe(false);
  start = performance.now();
  expect(await verifier.check(larger, initial, false, undefined, true)).toBe('noGain');
  const earlyMs = performance.now() - start;
  const valid = restoreSeedStack(strictThirdWhiteRows('strictThirdWhiteCompactGrowthRows.json', 604).decorations, [material], request);
  const baseline = await verifier.check(valid, ordinary);
  if (typeof baseline === 'string') throw Error(baseline);
  expect(noExtraArtifacts(ordinary.result, baseline.result)).toBe(true);
  const strict = await verifier.check(valid, ordinary, false, undefined, true);
  if (typeof strict === 'string') throw Error(strict);
  // Each result creates fresh layer IDs; all rendered fields and exact cells must match.
  const comparable = (r: typeof baseline.result) => ({
    ...r,
    decorations: r.decorations.map(d => ({ ...d, id: '' }))
  });
  expect(comparable(strict.result)).toEqual(comparable(baseline.result));
  expect(strict.tiles.length).toBe(baseline.tiles.length);
  expect(strict.tiles.every((tile, i) => Buffer.compare(tile.cells, baseline.tiles[i].cells) === 0)).toBe(true);
  process.stdout.write(`white artifact rejection: ${ordinaryMs.toFixed(2)} ms ordinary, ${earlyMs.toFixed(2)} ms early\n`);
}, 90000);

it.each([
  { rowsFile: 'strictThirdWhiteGrowthRows.json', count: 320, cap: 352, minCoverage: 0.3 },
  { rowsFile: 'strictThirdWhiteCompactGrowthRows.json', count: 373, cap: 400, minCoverage: 0.42 },
  { rowsFile: 'strictThirdWhiteEstablishedGrowthRows.json', count: 500, cap: 548, minCoverage: 0.665 },
  { rowsFile: 'strictThirdWhiteMatureGrowthRows.json', count: 538, cap: 554, minCoverage: 0.685 },
  { rowsFile: 'strictThirdWhiteMatureGrowthRows.json', count: 538, cap: 582, minCoverage: 0.711 }
])(
  'grows a strict small-pocket Third white seed ($count layers) within cap $cap',
  async ({ rowsFile, count, cap, minCoverage }) => {
    const { createDirectedWhiteGrowth, improvesWhite } = await import('./whitePrecision');
    const { resolveMaxOutsideCyan } = await import('./whiteFillGeometry');
    const { noExtraArtifacts } = await import('./qualityValidator');
    const { data, decorations } = strictThirdWhiteRows(rowsFile, cap);
    const { request, shape, material, verifier } = await createWhiteFixtureVerifier(data);
    const initial = await verifier.checkSeed(restoreSeedStack(decorations, [material], request));
    if (typeof initial === 'string') throw Error(initial);
    expect(initial.stack).toHaveLength(count);
    const growth = createDirectedWhiteGrowth(shape, material, 4, resolveMaxOutsideCyan(4, true), 0.05, cap, 0.0001);
    const next = growth(initial.stack, 0);
    if (!next) throw Error('missing coupled band');
    expect(next.length).toBeLessThanOrEqual(cap);
    const checked = await verifier.check(next, initial);
    if (typeof checked === 'string') throw Error(checked);
    expect(improvesWhite(checked.result, initial.result, 0.0001)).toBe(true);
    expect(noExtraArtifacts(initial.result, checked.result)).toBe(true);
    expect(checked.result.coveredRatio).toBeGreaterThan(minCoverage);
    expect(checked.result.spillSamples).toBe(0);
  },
  60000
);

it('reclaims a ten-layer mature Third white run without losing any covered sample', async () => {
  const { pruneZeroCoverageRun } = await import('./compaction');
  const { preservesWhiteCells } = await import('./precision');
  const { noExtraArtifacts } = await import('./qualityValidator');
  const { data, decorations } = strictThirdWhiteRows('strictThirdWhiteMatureCompactRows.json', 548);
  const { request, material, verifier } = await createWhiteFixtureVerifier(data);
  const before = await verifier.checkSeed(restoreSeedStack(decorations, [material], request));
  if (typeof before === 'string') throw Error(before);
  expect(before.stack).toHaveLength(548);
  const rank = verifier.rankRedundancy(before);
  const trial = pruneZeroCoverageRun(before, rank, 10);
  if (!trial) throw Error('missing mature compact run');
  expect(trial).toHaveLength(538);
  const shortRank = { soleSolid: new Uint32Array(548).fill(1), soleMask: new Uint32Array(548) };
  shortRank.soleSolid.fill(0, 10, 21);
  expect(pruneZeroCoverageRun(before, shortRank, 10)).toBeNull();
  const checked = await verifier.check(trial, before, true, before.result.verification?.covered);
  if (typeof checked === 'string') throw Error(checked);
  expect(preservesWhiteCells(before, checked)).toBe(true);
  expect(noExtraArtifacts(before.result, checked.result)).toBe(true);
  expect(checked.result.coveredRatio).toBeGreaterThanOrEqual(before.result.coveredRatio);
  expect(checked.result.leakSamples).toBeLessThan(before.result.leakSamples);
  expect(checked.result.spillSamples).toBe(0);
}, 60000);
