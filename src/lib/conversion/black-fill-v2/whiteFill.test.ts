import { expect, it, vi } from 'vitest';
import { filterPartOptionsByCamp } from '../../../data/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { outline } from '../../../test/blackFillFixtures';
import { startBlackFillV2 } from '../blackAreaFillWorkerClient';
import { classifyWhiteReplacement, hasNarrowWhitePocket, shouldTryRoyalCentralSeed, longestSeam, verifyWhiteTs } from './whiteFill';
import { composite, place } from './compositor';
import { describe as describeMat } from './materialGeometry';
import { analyzeShape, makeGrid } from './shapeAnalysis';
import { ensureBlackFillWasm } from './wasmKernel';
import { solveBlackFill } from './solver';
import { pocketRequest } from './pocketFixture';
import {
  buildMultiPocketSeedTrunks,
  buildSinkMask,
  findPerPocketSinkRects,
  splitConnectedMask,
  measureWhiteContour,
  outsideInBlock,
  royalSpiral,
  spiralTrial,
  whiteSpec
} from './whiteFillGeometry';
import type { FillRequest } from './types';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const box = (x: number, y: number) =>
  outline([
    [-x, -y],
    [x, -y],
    [x, y],
    [-x, y]
  ]);
const cases = {
  rectangle: box(16, 12),
  narrow: box(6, 18),
  curve: outline(Array.from({ length: 48 }, (_, i) => [18 * Math.cos((i * Math.PI) / 24), 18 * Math.sin((i * Math.PI) / 24)])),
  corner: outline([
    [-20, 16],
    [0, -20],
    [20, 16]
  ]),
  large: box(32, 32)
};
for (const whiteCamp of ['third', 'royal'] as const) {
  const parts = filterPartOptionsByCamp('deco', whiteCamp);
  const request: FillRequest = {
    whiteCamp,
    parts,
    atlas,
    draft: { target: cases.rectangle, dump: box(2, 2), activeZone: 'target' },
    options: { preferredLayerCount: 40, blackThreshold: 16, positionRange: 60, targetCoverage: 0.99 }
  };
  it(whiteCamp + ' plans larger outer layers and shrinks into the pocket', () => {
    const third = whiteCamp === 'third';
    const m = describeMat(parts.find(p => p.code === (third ? 'third_deco_45' : 'royal_deco_47'))!, request, 0)!;
    const shape = analyzeShape(request.draft, 60)!;
    const spec = whiteSpec(third, 16);
    const rect = { uNear: -2, uFar: 2, vLo: -2, vHi: 2, width: 4, depth: 4, area: 16, red: 0 };
    const stack = outsideInBlock(shape, m, spec, 0, rect, spec.baseGap, 24, 1, 0.35);
    expect(stack.length).toBeGreaterThan(1);
    expect(stack.length).toBeLessThanOrEqual(24);
    const depth = stack.map(p => (third ? p.sx : p.sy));
    expect(depth.every((d, i) => !i || d < depth[i - 1])).toBe(true);
    expect(stack[0].x).toBeLessThan(stack.at(-1)!.x);
    expect(Math.abs(stack.at(-1)!.x)).toBeLessThan(2);
  });
  // Run with WHITE_FILL_BENCH=1 to sample the live search with a 100-layer cap.
  it.skipIf(process.env.WHITE_FILL_BENCH !== '1')(
    whiteCamp + ' 30 second search snapshots',
    async () => {
      for (const [name, target] of Object.entries(cases)) {
        const start = performance.now();
        let next = 0;
        const times = [1, 5, 10, 30];
        let last = 'pending';
        const sample = (elapsed: number) => {
          while (next < times.length && elapsed >= times[next] * 1000) {
            process.stdout.write([whiteCamp, name, times[next++], last].join(',') + '\n');
          }
        };
        await solveBlackFill(
          {
            ...request,
            mode: 'search',
            draft: { ...request.draft, target },
            options: { ...request.options, maxLayerCount: 100 }
          },
          {
            stop: () => performance.now() - start >= 30000,
            onProgress: p => {
              sample(p.elapsedMs);
              const b = p.best;
              if (b && p.diagnostic) last = [p.elapsedMs, b.decorations.length, b.coveredRatio, b.leakRatio, b.lineLength, b.spillSamples].join(',');
            }
          }
        );
        sample(30000);
      }
    },
    220000
  );
  it(whiteCamp + ' enforces a hard cap at 100% and preserves white samples on reduction', async () => {
    let last: Uint8Array | undefined;
    let count = 0;
    let reductions = 0;
    const cap = whiteCamp === 'royal' ? 200 : 60;
    await solveBlackFill(
      { ...request, options: { ...request.options, maxLayerCount: cap, targetCoverage: 1, passes: 6 } },
      {
        onProgress: p => {
          if (!p.diagnostic || !p.best) return;
          const next = p.best.decorations.length;
          expect(next).toBeLessThanOrEqual(cap);
          const cells = p.diagnostic.cells;
          if (last && next < count) {
            reductions++;
            const before = last;
            expect(cells.every((cell, i) => (before[i] !== 2 || cell === 2) && (cell !== 4 || before[i] === 4))).toBe(true);
          }
          count = next;
          last = cells;
        }
      }
    );
    expect(count).toBeGreaterThan(0);
    if (whiteCamp === 'royal') expect(reductions).toBeGreaterThan(0);
    expect(await solveBlackFill({ ...request, options: { ...request.options, maxLayerCount: 0 } })).toBeNull();
  }, 15000);
  if (whiteCamp === 'third') {
    it('retains coverage mode for Third when cyan concentration is disabled', async () => {
      const result = await solveBlackFill({
        ...request,
        options: { ...request.options, maxLayerCount: 100, concentrateCyan: false, passes: 6 }
      });
      expect(result).not.toBeNull();
      expect(result!.decorations.length).toBeLessThanOrEqual(100);
      expect(result!.decorations.every(p => p.code === 'third_deco_45')).toBe(true);
      expect(result!.coveredRatio).toBeGreaterThan(0.6);
      expect(result!.leakRatio).toBeLessThan(0.12);
      expect(result!.spillSamples).toBe(0);
    }, 15000);
  }
  it(whiteCamp + ' rejects unavailable materials and invalid pockets', async () => {
    expect(
      await solveBlackFill({
        ...request,
        parts: parts.filter(p => !['third_deco_45', 'royal_deco_47'].includes(p.code))
      })
    ).toBeNull();
    expect(await solveBlackFill({ ...request, draft: { ...request.draft, target: box(1, 1) } })).toBeNull();
  });
  it(whiteCamp + ' respects the layer limit and publishes a preview', async () => {
    const frames: number[] = [];
    const result = await solveBlackFill(
      { ...request, options: { ...request.options, maxLayerCount: 40 } },
      {
        onProgress: p => {
          if (p.diagnostic) frames.push(p.best?.decorations.length ?? 0);
        }
      }
    );
    expect(frames.length).toBeGreaterThan(0);
    expect(Math.max(...frames)).toBeLessThanOrEqual(40);
    expect(result?.decorations.length).toBeLessThanOrEqual(40);
  });
  for (const [name, target] of Object.entries(cases)) {
    it(whiteCamp + ' ' + name, async () => {
      const start = performance.now();
      const result = await solveBlackFill({
        ...request,
        draft: { ...request.draft, target },
        options: { ...request.options, maxLayerCount: 500, concentrateCyan: false, passes: 6 }
      });
      if (!result) throw Error('No fill');
      const { decorations, coveredRatio, spillSamples, leakRatio } = result;
      process.stdout.write(
        [
          whiteCamp,
          name,
          Math.round(performance.now() - start),
          decorations.length,
          (coveredRatio * 100).toFixed(2),
          (leakRatio * 100).toFixed(2),
          spillSamples
        ].join(' ') + '\n'
      );
      expect(spillSamples).toBe(0);
      expect(decorations.length).toBeLessThanOrEqual(500);
      expect(coveredRatio).toBeGreaterThan(name === 'rectangle' ? 0.45 : 0.2);
      const third = whiteCamp === 'third';
      expect(
        decorations.every(
          p =>
            p.code === (third ? 'third_deco_45' : 'royal_deco_47') &&
            Math.abs(p.scaleX) >= 0.001 &&
            Math.abs(p.scaleY) >= 0.001 &&
            Math.abs(p.scaleX) <= 5 &&
            Math.abs(p.scaleY) <= 5
        )
      ).toBe(true);
      expect(decorations.some(p => p.rotation !== 0 || p.scaleX !== 0.5 || p.scaleY !== 0.5)).toBe(true);
      if (name === 'rectangle' || name === 'curve') {
        expect(leakRatio).toBeLessThan(0.1);
        expect(result.lineLength).toBeLessThan(32);
      }
    }, 30000);
  }
  it(whiteCamp + ' keeps searching after first preview until stopped', async () => {
    let frames = 0;
    let checks = 0;
    const result = await solveBlackFill(
      { ...request, mode: 'search' },
      {
        onProgress: p => {
          if (p.best) frames = p.pass;
        },
        stop: () => ++checks > 4
      }
    );
    expect(checks).toBe(5);
    expect(frames).toBeGreaterThanOrEqual(1);
    expect(result?.spillSamples).toBe(0);
    const abort = new AbortController();
    abort.abort();
    expect(await solveBlackFill(request, { signal: abort.signal })).toBeNull();
  }, 15000);
}

it('measures coloured runs without joining across row boundaries', () => {
  expect(longestSeam(Uint8Array.of(0, 4, 4, 4, 0, 4, 0, 0, 4), 3, 0.5)).toBe(1.5);
  expect(longestSeam(Uint8Array.of(0, 4, 4, 4, 4, 0), 3, 1)).toBe(2);
});

it('applies the latest cleaner frame even at lower coverage and isolates cancelled sessions', () => {
  const workers: FakeWorker[] = [];
  class FakeWorker {
    constructor() {
      workers.push(this);
    }
    terminate = vi.fn();
    postMessage = vi.fn();
    onmessage = vi.fn();
    emit(best: unknown) {
      this.onmessage({
        data: { type: 'progress', progress: { phase: 'verify', best, pass: 1, layouts: 1, elapsedMs: 1 } }
      });
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  const originalNavigator = globalThis.navigator;
  vi.stubGlobal('navigator', { ...originalNavigator, hardwareConcurrency: 2 });
  try {
    const req: FillRequest = {
      whiteCamp: 'third',
      parts: [],
      atlas,
      draft: { target: cases.rectangle, dump: box(2, 2), activeZone: 'target' },
      options: { preferredLayerCount: 40, blackThreshold: 16, positionRange: 60, targetCoverage: 0.99 }
    };
    const preview = vi.fn();
    const first = startBlackFillV2(req, preview, vi.fn());
    first.cancel();
    workers[0].emit({ coveredRatio: 1, leakRatio: 0, decorations: [] });
    expect(preview).not.toHaveBeenCalled();
    const next = startBlackFillV2(req, preview, vi.fn());
    workers[1].emit({ coveredRatio: 0.8, leakRatio: 0.1, decorations: [] });
    const clean = { coveredRatio: 0.77, leakRatio: 0, decorations: [] };
    workers[1].emit(clean);
    workers[1].emit(null);
    expect(preview.mock.lastCall?.[0].best).toBe(clean);
    expect(next.stopAndApply()).toBe(clean);
    expect(next.stopAndApply()).toBeNull();
    expect(workers).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('never overwrites the champion diagnostic when a multi-worker white frame is rejected', () => {
  const workers: FakeWorker[] = [];
  class FakeWorker {
    constructor() {
      workers.push(this);
    }
    terminate = vi.fn();
    postMessage = vi.fn();
    onmessage = vi.fn();
    emit(best: unknown, diagnostic: { width: number; height: number; cells: Uint8Array }) {
      this.onmessage({
        data: { type: 'progress', progress: { phase: 'verify', best, diagnostic, pass: 1, layouts: 10, elapsedMs: 50 } }
      });
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  const originalNavigator = globalThis.navigator;
  vi.stubGlobal('navigator', { ...originalNavigator, hardwareConcurrency: 6 });
  try {
    const req: FillRequest = {
      whiteCamp: 'royal',
      parts: [],
      atlas,
      draft: { target: cases.rectangle, dump: box(2, 2), activeZone: 'target' },
      options: {
        preferredLayerCount: 40,
        maxLayerCount: 300,
        blackThreshold: 16,
        positionRange: 60,
        targetCoverage: 0.99
      }
    };
    const preview = vi.fn();
    const session = startBlackFillV2(req, preview, vi.fn());
    expect(workers.length).toBeGreaterThan(1);

    const champBest = { coveredRatio: 0.82, leakRatio: 0.01, decorations: Array(290).fill({}) };
    const champDiag = { width: 4, height: 4, cells: Uint8Array.of(2, 2, 2, 2) };
    workers[0].emit(champBest, champDiag);

    const worseBest = { coveredRatio: 0.25, leakRatio: 0.02, decorations: Array(50).fill({}) };
    const worseDiag = { width: 4, height: 4, cells: Uint8Array.of(1, 1, 1, 2) };
    workers[1].emit(worseBest, worseDiag);

    const lastCall = preview.mock.lastCall?.[0];
    expect(lastCall?.best).toBe(champBest);
    expect(lastCall?.diagnostic).toBe(champDiag);
    session.cancel();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('matches WASM bf_validate_white bit-for-bit with TypeScript verifyWhiteTs', async () => {
  const wasm = await ensureBlackFillWasm();
  if (!wasm) throw new Error('White fill parity requires the WASM kernel');
  const parts = filterPartOptionsByCamp('deco', 'third');
  const target = outline([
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
  const dump = outline(
    [
      [8.25, -6.7],
      [7.8, 7.4],
      [12.2, -0.3]
    ],
    'd'
  );
  const req: FillRequest = {
    whiteCamp: 'third',
    parts,
    atlas,
    draft: { target, dump, activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: 100,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99,
      concentrateCyan: true,
      passes: 2
    }
  };
  const part = parts.find(p => p.code === 'third_deco_45')!;
  const m = describeMat(part, req, 0)!;
  const shape = analyzeShape(req.draft, 60)!;
  const grid = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const res = await solveBlackFill(req);
  expect(res).not.toBeNull();
  const stack = res!.decorations
    .slice()
    .reverse()
    .map(d => place(m, { x: d.x, y: d.y }, d.scaleX, d.scaleY, (d.rotation * Math.PI) / 180, { x: 0, y: 0 }));
  for (const concentrateCyan of [true, false, 64] as const) {
    const tsOut = verifyWhiteTs(stack, grid, 16, concentrateCyan);
    const mask = new Uint8Array(grid.zone.length);
    const cells = new Uint8Array(grid.zone.length);
    const wMetrics = wasm.validateWhiteStack(stack, grid, 16, concentrateCyan, mask, cells);
    if (!tsOut) {
      expect(wMetrics).toBeNull();
      continue;
    }
    expect(wMetrics).not.toBeNull();
    expect(wMetrics!.coveredRatio).toBeCloseTo(tsOut.best.coveredRatio, 12);
    expect(wMetrics!.leakRatio).toBeCloseTo(tsOut.best.leakRatio, 12);
    expect(wMetrics!.leakSamples).toBe(tsOut.best.leakSamples);
    expect(wMetrics!.spillSamples).toBe(tsOut.best.spillSamples);
    expect(wMetrics!.largestLeakArea).toBeCloseTo(tsOut.best.largestLeakArea, 12);
    expect(wMetrics!.exposedSamples).toBe(tsOut.best.exposedSamples);
    expect(wMetrics!.lineLength).toBeCloseTo(tsOut.best.lineLength ?? 0, 12);
    expect(mask).toEqual(tsOut.mask);
    expect(cells).toEqual(tsOut.diagnostic.cells);
  }
}, 20000);

it('fits the white edge using opacity and ignores transparent and cyan pixels', () => {
  const parts = filterPartOptionsByCamp('deco', 'third');
  const request: FillRequest = {
    whiteCamp: 'third',
    parts,
    atlas,
    draft: { target: cases.rectangle, dump: box(2, 2), activeZone: 'target' },
    options: { preferredLayerCount: 40, blackThreshold: 16, positionRange: 60, targetCoverage: 0.99 }
  };
  const m = describeMat(parts.find(p => p.code === 'third_deco_45')!, request, 0)!;
  const rim = measureWhiteContour(m, 16)!;
  expect(rim.height).toBe(21);
  expect(rim.width).toBeCloseTo(1.062, 2);
  expect(rim.slope).toBeCloseTo(0.183, 2);
  expect(rim.center.x).toBeCloseTo(-4.63, 2);
  expect(measureWhiteContour({ ...m, rgba: m.rgba.map(() => 0) }, 16)).toBeUndefined();
});

it('winds Royal into the pocket and keeps the top layer fixed during spiral refinement', () => {
  const parts = filterPartOptionsByCamp('deco', 'royal');
  const request: FillRequest = {
    whiteCamp: 'royal',
    parts,
    atlas,
    draft: { target: cases.curve, dump: box(2, 2), activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: 100,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99
    }
  };
  const shape = analyzeShape(request.draft, 60)!;
  const m = describeMat(parts.find(p => p.code === 'royal_deco_47')!, request, 0)!;
  const stack = royalSpiral(shape, m, 100, 0);
  expect(stack).toHaveLength(100);
  expect(stack.every((p, i) => !i || (p.sy < stack[i - 1].sy && p.deg !== stack[i - 1].deg))).toBe(true);
  const result = verifyWhiteTs(stack, makeGrid(shape.polygon, shape.dump, 1 / 12), 16, 0);
  expect(result!.best.coveredRatio).toBeGreaterThan(0.45);
  expect(result!.best.leakRatio).toBeLessThan(0.025);
  const inner = stack.slice(30);
  const trial = spiralTrial(inner, shape, 4)!;
  expect(trial.at(-1)).toBe(inner.at(-1));
  expect(trial[0].sy).toBeGreaterThan(inner[0].sy);
  expect(trial[0].deg).not.toBe(inner[0].deg);
});

it.each([-1, 1])(
  'keeps saturated cyan in the triangular pocket on side %i',
  async side => {
    const reflect = (points: number[][]) => points.map(([x, y]): [number, number] => [side * x, y]);
    const target = outline(
      reflect([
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
      ])
    );
    const dump = outline(
      reflect([
        [8.25, -6.7],
        [7.8, 7.4],
        [12.2, -0.3]
      ]),
      'd'
    );
    const parts = filterPartOptionsByCamp('deco', 'third');
    const request: FillRequest = {
      whiteCamp: 'third',
      parts,
      atlas,
      mode: 'search',
      draft: { target, dump, activeZone: 'target' },
      options: {
        preferredLayerCount: 40,
        maxLayerCount: 100,
        blackThreshold: 16,
        positionRange: 60,
        targetCoverage: 0.99
      }
    };
    let pass = 0;
    const best = await solveBlackFill(request, {
      stop: () => pass >= 5,
      onProgress: p => {
        pass = p.pass;
      }
    });
    expect(best).toBeTruthy();
    expect(best!.decorations.length).toBeLessThanOrEqual(100);
    expect(best!.coveredRatio).toBeGreaterThan(0.03);
    const shape = analyzeShape(request.draft, 60)!;
    const grid = makeGrid(shape.polygon, shape.dump, 1 / 12);
    const m = describeMat(parts.find(p => p.code === 'third_deco_45')!, request, 0)!;
    const stack = best!.decorations
      .slice()
      .reverse()
      .map(p => place(m, p, p.scaleX, p.scaleY, (p.rotation * Math.PI) / 180, { x: 0, y: 0 }));
    const rgba = composite(stack, grid);
    const peak = [0, 0, 0];
    grid.zone.forEach((zone, i) => {
      const j = i * 4;
      const cyan = ((Math.min(rgba[j + 1], rgba[j + 2]) - rgba[j]) * rgba[j + 3]) / 255;
      peak[zone] = Math.max(peak[zone], cyan);
    });
    expect(peak[1]).toBeLessThanOrEqual(36);
    expect(peak[2]).toBeGreaterThan(200);
  },
  20000
);

it('improves screenshot D-shape white coverage with strict cyan concentration', async () => {
  const parts = filterPartOptionsByCamp('deco', 'third');
  const target = outline([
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
  const dump = outline(
    [
      [8.25, -6.7],
      [7.8, 7.4],
      [12.2, -0.3]
    ],
    'd'
  );
  const res = await solveBlackFill({
    whiteCamp: 'third',
    parts,
    atlas,
    draft: { target, dump, activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: 200,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99,
      concentrateCyan: true,
      passes: 4
    }
  });
  expect(res).not.toBeNull();
  expect(res!.spillSamples).toBe(0);
  expect(res!.decorations.length).toBeLessThanOrEqual(200);
  expect(res!.coveredRatio).toBeGreaterThan(0.3);
  expect(res!.leakRatio).toBeLessThan(0.025);
}, 30000);

function royalDOutlines() {
  return {
    target: outline([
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
    ]),
    dump: outline(
      [
        [8.25, -6.7],
        [7.8, 7.4],
        [12.2, -0.3]
      ],
      'd'
    )
  };
}
it('uses full 300-layer budget cleanly on screenshot D-shape for both third and royal', async () => {
  const { target, dump } = royalDOutlines();

  const thirdRes = await solveBlackFill({
    whiteCamp: 'third',
    parts: filterPartOptionsByCamp('deco', 'third'),
    atlas,
    draft: { target, dump, activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: 300,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99,
      concentrateCyan: true,
      passes: 3
    }
  });
  expect(thirdRes).not.toBeNull();
  expect(thirdRes!.spillSamples).toBe(0);
  expect(thirdRes!.decorations.length).toBeLessThanOrEqual(300);
  expect(thirdRes!.decorations.length).toBeGreaterThan(240);
  expect(thirdRes!.coveredRatio).toBeGreaterThan(0.55);
  expect(thirdRes!.leakRatio).toBeLessThan(0.025);

  const royalRes = await solveBlackFill({
    whiteCamp: 'royal',
    parts: filterPartOptionsByCamp('deco', 'royal'),
    atlas,
    draft: { target, dump, activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: 300,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99,
      passes: 3
    }
  });
  expect(royalRes).not.toBeNull();
  expect(royalRes!.spillSamples).toBe(0);
  expect(royalRes!.decorations.length).toBeLessThanOrEqual(300);
  expect(royalRes!.coveredRatio).toBeGreaterThan(0.68);
  expect(royalRes!.leakRatio).toBeLessThan(0.03);
}, 40000);

it('seeds both D pockets with visible cyan and verifies the final fill', async () => {
  const parts = filterPartOptionsByCamp('deco', 'third');
  const request = pocketRequest(atlas, parts);
  const shape = analyzeShape(request.draft, 60)!;
  const m = describeMat(parts.find(p => p.code === 'third_deco_45')!, request, 0)!;
  const grid = makeGrid(shape.polygon, shape.dumps!, 1 / 12);
  const coarse = (stack: Parameters<typeof verifyWhiteTs>[0]) => {
    const v = verifyWhiteTs(stack, shape.grid, 16, true);
    return v && { ...v.best, mask: v.mask, cells: v.diagnostic.cells };
  };
  const fine = (stack: Parameters<typeof verifyWhiteTs>[0]) => !!verifyWhiteTs(stack, grid, 16, true);
  const spec = whiteSpec(true, 16);
  const seed = buildMultiPocketSeedTrunks(shape, m, spec, 500, coarse, fine, 0);
  expect(seed).toBeTruthy();
  expect(seed!.stack.length).toBeLessThanOrEqual(72);
  const pixels = composite(seed!.stack, grid);
  const pockets = splitConnectedMask(grid, buildSinkMask(grid, null));
  expect(pockets).toHaveLength(2);
  for (const pocket of pockets) {
    expect(
      pocket.some(i => {
        const j = i * 4;
        return (Math.min(pixels[j + 1], pixels[j + 2]) - pixels[j]) * pixels[j + 3] > 100 * 255;
      })
    ).toBe(true);
  }
  expect(buildMultiPocketSeedTrunks(shape, m, spec, 1, coarse, fine, 0)).toBeNull();
  expect(
    buildMultiPocketSeedTrunks(shape, m, spec, 500, stack => (stack.some(p => p.y < 0) && stack.some(p => p.y > 0) ? null : coarse(stack)), fine, 0)
  ).toBeNull();
  const best = await solveBlackFill({ ...request, options: { ...request.options, passes: 1 } });
  expect(best?.spillSamples).toBe(0);
  expect(best!.decorations.length).toBeLessThanOrEqual(500);
  expect(best!.coveredRatio).toBeGreaterThan(0.7);
  expect(best!.leakRatio).toBeLessThan(0.01);
}, 60000);

it('keeps independent rectangles for unequal pockets with overlapping projections', () => {
  const grid = makeGrid(
    [
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 20 },
      { x: 0, y: 20 }
    ],
    [],
    0.25
  );
  const sink = new Uint8Array(grid.zone.length);
  for (let y = 5; y < 30; y++) {
    sink.fill(1, y * grid.width + 5, y * grid.width + 30);
    if (y < 12) sink.fill(1, y * grid.width + 50, y * grid.width + 57);
  }
  const rects = findPerPocketSinkRects(grid, sink, null, 0);
  expect(rects.some(r => r.uFar < 10)).toBe(true);
  expect(rects.some(r => r.uNear > 10)).toBe(true);
  expect(rects.every(r => r.depth < 8)).toBe(true);
});

it('uses both opposing triangular pockets in the composited D layout', async () => {
  const parts = filterPartOptionsByCamp('deco', 'third');
  const request = pocketRequest(atlas, parts);
  // Approximate screenshot pin centres, scaled to the existing D fixture height.
  const pins = (points: number[][], id: string) =>
    outline(
      points.map(([x, y]) => [(x - 1250) / 11, (y - 577) / 11]),
      id
    );
  const target = pins(
    [
      [1255, 370],
      [1382, 592],
      [1273, 783],
      [1241, 777],
      [1186, 750],
      [1154, 704],
      [1130, 658],
      [1122, 612],
      [1123, 543],
      [1145, 482],
      [1181, 427]
    ],
    't'
  );
  const upper = pins(
    [
      [1202, 462],
      [1271, 459],
      [1239, 525]
    ],
    'u'
  );
  const lower = pins(
    [
      [1237, 654],
      [1203, 719],
      [1267, 721]
    ],
    'l'
  );
  request.draft = { target, dump: upper, dumps: [upper, lower], activeZone: 'target' };
  const shape = analyzeShape(request.draft, 60)!;
  const grid = makeGrid(shape.polygon, shape.dumps!, 1 / 12);
  const m = describeMat(parts.find(p => p.code === 'third_deco_45')!, request, 0)!;
  const best = await solveBlackFill({ ...request, options: { ...request.options, passes: 1 } });
  expect(best?.spillSamples).toBe(0);
  const stack = best!.decorations
    .slice()
    .reverse()
    .map(p => place(m, p, p.scaleX, p.scaleY, (p.rotation * Math.PI) / 180, { x: 0, y: 0 }));
  const pixels = composite(stack, grid);
  const counts = splitConnectedMask(grid, buildSinkMask(grid, null)).map(
    indices =>
      indices.filter(i => {
        const j = i * 4;
        return (Math.min(pixels[j + 1], pixels[j + 2]) - pixels[j]) * pixels[j + 3] > 100 * 255;
      }).length
  );
  expect(stack.length).toBeLessThanOrEqual(500);
  expect(best!.coveredRatio).toBeGreaterThan(0.8);
  expect(best!.leakRatio).toBeLessThan(0.003);
  expect(counts).toHaveLength(2);
  expect(Math.min(...counts)).toBeGreaterThan(100);
}, 60000);

it('grows white on both sides before publishing the first two-pocket preview', async () => {
  const parts = filterPartOptionsByCamp('deco', 'third');
  const request = pocketRequest(atlas, parts);
  const pins = (points: number[][], id: string) =>
    outline(
      points.map(([x, y]) => [(x - 271) / 11, (y - 310) / 11]),
      id
    );
  const target = pins(
    [
      [288, 99],
      [409, 315],
      [291, 522],
      [248, 503],
      [207, 467],
      [158, 419],
      [133, 357],
      [134, 278],
      [153, 211],
      [211, 150]
    ],
    't'
  );
  const upper = pins(
    [
      [225, 204],
      [309, 203],
      [271, 262]
    ],
    'u'
  );
  const lower = pins(
    [
      [272, 374],
      [219, 438],
      [306, 443]
    ],
    'l'
  );
  request.draft = { target, dump: upper, dumps: [upper, lower], activeZone: 'target' };
  const shape = analyzeShape(request.draft, 60)!;
  const grid = makeGrid(shape.polygon, shape.dumps!, 1 / 12);
  const m = describeMat(parts.find(p => p.code === 'third_deco_45')!, request, 0)!;
  let preview = false;
  const best = await solveBlackFill(
    { ...request, mode: 'search', searchOffset: 1, searchStride: 4 },
    {
      stop: () => preview,
      onProgress: p => {
        if (p.best) preview = true;
      }
    }
  );
  expect(best?.spillSamples).toBe(0);
  expect(best!.decorations.length).toBeLessThanOrEqual(64);
  const stack = best!.decorations
    .slice()
    .reverse()
    .map(p => place(m, p, p.scaleX, p.scaleY, (p.rotation * Math.PI) / 180, { x: 0, y: 0 }));
  // Remove each branch in turn. Its marginal contribution must include
  // white target samples, not just cyan in a permitted triangle.
  const full = verifyWhiteTs(stack, grid, 16, true)!;
  for (const side of [-1, 1]) {
    const other = stack.filter(p => side * p.y < 0);
    const partial = verifyWhiteTs(other, grid, 16, true)!;
    expect(full.best.coveredRatio - partial.best.coveredRatio).toBeGreaterThan(0.01);
  }
}, 15000);

it('accepts a better independent finite Royal layout without unlocking compact or live coverage', () => {
  // Real D-polygon intermediate and independently verified better base.
  const previous = {
    coveredRatio: 0.5960776569616035,
    leakSamples: 675,
    largestLeakArea: 1.6597222222222219,
    spillSamples: 0
  };
  const next = {
    coveredRatio: 0.6727595867839996,
    leakSamples: 140,
    largestLeakArea: 0.26388888888888884,
    spillSamples: 0
  };
  const context = {
    forceFewer: false,
    third: false,
    live: false,
    phase: 'verify' as const,
    singlePocket: true,
    previousCount: 300,
    nextCount: 294,
    previousScore: 0.556694258645894,
    score: 0.6569170078444622
  };
  expect(classifyWhiteReplacement(previous, next, context)).toEqual({ gain: true, fewer: false });
  for (const override of [{ forceFewer: true }, { third: true }, { live: true }, { phase: 'patch' as const }, { phase: 'compact' as const }, { score: 0.5 }]) {
    expect(classifyWhiteReplacement(previous, next, { ...context, ...override }).fewer).toBe(true);
  }
  for (const bad of [{ leakSamples: 676 }, { largestLeakArea: 1.7 }, { spillSamples: 1 }, { coveredRatio: 0.59 }]) {
    expect(classifyWhiteReplacement(previous, { ...next, ...bad }, context)).toEqual({ gain: false, fewer: true });
  }
});

it('uses a clean smaller live Royal seed only for a narrow off-centre pocket', async () => {
  const { createVerifier } = await import('./precision');
  const { restoreSeedStack } = await import('./solver');
  const { target, dump } = royalDOutlines();
  const request: FillRequest = {
    whiteCamp: 'royal',
    mode: 'search',
    parts: filterPartOptionsByCamp('deco', 'royal'),
    atlas,
    draft: { target, dump, activeZone: 'target' },
    options: {
      preferredLayerCount: 300,
      maxLayerCount: 300,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 1,
      minDecoScale: 0.05,
      maxLeakRatio: 0.0002,
      passes: 1
    }
  };
  const shape = analyzeShape(request.draft, 60);
  if (!shape) throw Error('missing D geometry');
  expect(hasNarrowWhitePocket(shape)).toBe(true);
  const square = analyzeShape({ target: cases.rectangle, dump: box(2, 2), activeZone: 'target' }, 60);
  if (!square) throw Error('missing square geometry');
  expect(hasNarrowWhitePocket(square)).toBe(false);
  const rotated = {
    ...shape,
    dump: shape.dump.map(p => ({
      x: p.x * Math.SQRT1_2 - p.y * Math.SQRT1_2,
      y: p.x * Math.SQRT1_2 + p.y * Math.SQRT1_2
    }))
  };
  expect(hasNarrowWhitePocket(rotated)).toBe(true);
  const result = await solveBlackFill(request);
  if (!result) throw Error('missing live seed');
  expect(result.decorations.length).toBeLessThanOrEqual(80);
  expect(result.coveredRatio).toBeGreaterThan(0.12);
  expect(result.leakSamples).toBe(0);
  const part = request.parts.find(p => p.code === 'royal_deco_47');
  const material = part && describeMat(part, request, 0);
  if (!material) throw Error('missing Royal material');
  const verifier = createVerifier(request, shape, 128, [material], async () => {});
  const exact = await verifier.checkSeed(restoreSeedStack(result.decorations, [material], request));
  if (typeof exact === 'string') throw Error(exact);
  expect(exact.result.verification?.scale).toBe(8);
  expect(exact.result.coveredRatio).toBeGreaterThan(0.12);
  expect(exact.result.leakSamples).toBe(0);
  expect(exact.result.spillSamples).toBe(0);
}, 60000);

it('constructs a clean central Royal seed without replacing the low-budget search', async () => {
  const { createVerifier } = await import('./precision');
  const { restoreSeedStack } = await import('./solver');
  const parts = filterPartOptionsByCamp('deco', 'royal');
  const request: FillRequest = {
    whiteCamp: 'royal',
    mode: 'search',
    parts,
    atlas,
    draft: { target: cases.rectangle, dump: box(2, 2), activeZone: 'target' },
    options: {
      preferredLayerCount: 300,
      maxLayerCount: 300,
      positionRange: 60,
      targetCoverage: 1,
      blackThreshold: 16,
      minDecoScale: 0.05
    }
  };
  let published = false;
  const seeded = await solveBlackFill(request, {
    stop: () => published,
    onProgress: p => {
      if (p.best) published = true;
    }
  });
  if (!seeded) throw Error('missing central seed');
  expect(seeded.decorations.length).toBeLessThanOrEqual(100);
  expect(seeded.coveredRatio).toBeGreaterThan(0.06);
  expect(seeded.leakSamples).toBe(0);
  const shape = analyzeShape(request.draft, 60);
  const part = parts.find(p => p.code === 'royal_deco_47');
  const material = part && describeMat(part, request, 0);
  if (!shape || !material) throw Error('missing central geometry');
  const verifier = createVerifier(request, shape, 128, [material], async () => {});
  const exact = await verifier.checkSeed(restoreSeedStack(seeded.decorations, [material], request));
  if (typeof exact === 'string') throw Error(exact);
  expect(exact.result.verification?.scale).toBe(8);
  expect(exact.result.coveredRatio).toBeGreaterThan(0.06);
  expect(exact.result.leakSamples).toBe(0);
  expect(exact.result.spillSamples).toBe(0);
  // The low-budget solver is time-dependent, so assert the exact gate
  // rather than assuming which ordinary preview happens to arrive first.
  expect(shouldTryRoyalCentralSeed(shape, 300, true)).toBe(true);
  expect(shouldTryRoyalCentralSeed(shape, 250, true)).toBe(false);
  expect(shouldTryRoyalCentralSeed(shape, 200, true)).toBe(false);
  expect(shouldTryRoyalCentralSeed(shape, 300, false)).toBe(false);
}, 60000);
