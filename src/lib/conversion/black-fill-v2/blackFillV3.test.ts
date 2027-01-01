import { redistribute } from './layoutOptimizer';
import { patchFit } from './patchFit';
import { contributions } from './rebuildRim';
import { rimGaps, rimPoses } from './rimSearch';
import { weakestSlot } from './relocateStroke';
import { slideAlongEdge } from './edgeContact';
import { contained } from './compositor';
import { budgets } from './globalSearch';
import { describe, expect, it, vi } from 'vitest';
import { startBlackFillV2 } from '../blackAreaFillWorkerClient';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile, renderDecorations } from '../../../test/blackFillAudit';
import { fillCases } from '../../../test/blackFillFixtures';
import { mixedRoute } from './beamSearch';
import { layer, place } from './compositor';
import { criticalSamples } from './criticalSamples';
import { compactLayout } from './losslessOptimizer';
import { materials } from './materialGeometry';
import { innerMask } from './occlusionPlanner';
import { lossless, validator } from './qualityValidator';
import { analyzeShape, makeGrid } from './shapeAnalysis';
import { initialBlackWorkingBudget, restoreSeedStack, solveBlackFill } from './solver';
import eggFullBudgetSeed from './fixtures/eggFullBudgetSeed.json';
import { ensureBlackFillWasm } from './wasmKernel';
import { strokeRuns } from './strokeRuns';
import type { BlackFillV2Result, Material } from './types';

const request = {
  draft: fillCases.contrast,
  atlas: decodePngFile('public/assets/gaf/decorations.png'),
  parts: filterPartOptionsByCamp('deco', 'third'),
  options: { preferredLayerCount: 40, blackThreshold: 32, positionRange: 60, targetCoverage: 1, passes: 1 }
};
const shape = analyzeShape(request.draft, 60)!;
const tick = () => undefined;
const zero = { x: 0, y: 0 };
const square: Material = {
  part: request.parts[0],
  width: 8,
  height: 8,
  originX: -4,
  originY: -4,
  rgba: Uint8Array.from({ length: 256 }, (_, i) => (i % 4 === 3 ? 255 : 0)),
  hull: [
    { x: -4.5, y: -4.5 },
    { x: 4.5, y: -4.5 },
    { x: 4.5, y: 4.5 },
    { x: -4.5, y: 4.5 }
  ],
  core: zero,
  pivot: zero,
  ratio: 0,
  quality: 1,
  blackArea: 64,
  rimLength: 8,
  colorArea: 0,
  area: 64,
  tip: 0,
  tangent: 0
};
const tile = (x: number, y = 0, s = 1) => place(square, { x, y }, s, s, 0);

describe('V3 lossless reduction', () => {
  it('rejects moved black samples even with higher total coverage, leakage and backdrop regressions', async () => {
    const check = await validator(shape, request, tick);
    const before = (await check([tile(-5)]))!;
    const moved = (await check([tile(5, 0, 1.1)]))!;
    expect(moved.result.coveredRatio).toBeGreaterThan(before.result.coveredRatio);
    expect(lossless(before, moved)).toBe(false);
    expect(lossless(before, (await check([tile(-5), tile(5)]))!)).toBe(true);
    for (const key of ['spillSamples', 'leakSamples', 'largestLeakArea', 'exposedSamples', 'backgroundLoss']) {
      expect(lossless(before, { ...before, result: { ...before.result, [key]: 1 } })).toBe(false);
    }
  });

  it('rechecks dependencies after each splice, including below budget and at a 100% target', async () => {
    const check = await validator(shape, request, tick);
    const stack = [tile(-5), tile(-5), tile(5), tile(5)];
    const verified = (await check(stack))!;
    const sizes: number[] = [];
    const end = await compactLayout({ stack, verified }, shape, [square], 32, tick, check, layout => {
      expect(lossless(verified, layout.verified)).toBe(true);
      sizes.push(layout.stack.length);
    });
    expect(sizes).toEqual([3, 2]);
    expect(end.verified.result.originalLayerCount).toBe(4);
    expect(end.verified.result.coveredRatio).toBeGreaterThanOrEqual(verified.result.coveredRatio);
  });

  it('refits two overlapping strokes when neither can be removed alone', async () => {
    const check = await validator(shape, request, tick);
    const stack = [tile(-1), tile(1)];
    const verified = (await check(stack))!;
    const end = await compactLayout({ stack, verified }, shape, [square], 32, tick, check, () => {});
    expect(end.stack).toHaveLength(1);
    expect(lossless(verified, end.verified)).toBe(true);
  });

  it('never publishes a failed fine validation even when coarse masks are identical', async () => {
    const stack = [tile(-5), tile(-5)];
    const verified = (await (await validator(shape, request, tick))(stack))!;
    const end = await compactLayout(
      { stack, verified },
      shape,
      [square],
      32,
      tick,
      async () => null,
      () => {
        throw Error('invalid');
      }
    );
    expect(end.stack).toBe(stack);
  });

  it.each([
    { xs: [-1, 0, 1], count: 1 },
    { xs: [-6, -4, 4, 6], count: 2 }
  ])('rebuilds a whole interval at $xs when partial edits fail validation', async ({ xs, count }) => {
    const check = await validator(shape, request, tick);
    const stack = xs.map(x => tile(x));
    const verified = (await check(stack))!;
    // Force the search past cheaper splices, then use the real fine validator.
    const end = await compactLayout(
      { stack, verified },
      shape,
      [square],
      32,
      tick,
      async trial => {
        if (trial.length !== count || trial.some(p => stack.includes(p))) return null;
        return check(trial);
      },
      () => {}
    );
    expect(end.stack).toHaveLength(count);
    expect(lossless(verified, end.verified)).toBe(true);
  });

  it('builds two, four and eight stroke runs in painter order', () => {
    const stack = [tile(0, -7, 0.18)];
    const mask = innerMask(stack, shape, 32);
    const runs = strokeRuns(stack, mask, shape, 32, 8);
    expect(new Set(runs.map(run => run.length))).toEqual(new Set([2, 4, 8]));
    expect(runs.every(run => run.every(s => s.pose.sx === stack[0].sx))).toBe(true);
  });

  it('merges spatial neighbours without moving the intervening layer', async () => {
    const check = await validator(shape, request, tick);
    const middle = tile(10, 8, 0.6);
    const stack = [tile(-2), middle, tile(-1)];
    const verified = (await check(stack))!;
    const end = await compactLayout({ stack, verified }, shape, [square], 32, tick, check, () => {});
    expect(end.stack).toHaveLength(2);
    expect(end.stack).toContain(middle);
    expect(lossless(verified, end.verified)).toBe(true);
  });

  it('closes an eight-stroke dependency chain only when the entire path fits', async () => {
    const bits = new Int32Array(Math.ceil(shape.grid.zone.length / 32));
    const chain = Array.from({ length: 8 }, (_, i) => {
      const words = Int32Array.of(i + 1, i + 2);
      const color = (1 << (7 - i)) - 1;
      return {
        pose: tile(i),
        words,
        solid: Int32Array.of((1 << (8 - i)) - 1, color),
        tint: Int32Array.of(0, color),
        area: 15 - 2 * i,
        inward: 1
      };
    });
    expect(await mixedRoute(chain[0], bits, shape, bits, chain, 7, tick)).toBeNull();
    expect(await mixedRoute(chain[0], bits, shape, bits, chain, 8, tick)).toEqual(chain);
  });

  it('can finish real material analysis and stop or discard a verified exact-mode preview', async () => {
    const pool = await materials(request, tick);
    expect(pool.length).toBeGreaterThan(1);
    const wasm = (await ensureBlackFillWasm())!;
    const registered = vi.spyOn(wasm, 'ensureGrid');
    const released = vi.spyOn(wasm, 'releaseGrid');
    const checkReleased = () => {
      const keys = new Set(released.mock.calls.map(([key]) => key));
      expect(registered.mock.calls.length).toBeGreaterThan(0);
      expect(registered.mock.calls.every(([key]) => keys.has(key))).toBe(true);
      registered.mockClear();
      released.mockClear();
    };
    try {
      let ready = false;
      const preview = await solveBlackFill(request, {
        onProgress: p => {
          if (p.best) ready = true;
        },
        stop: () => ready
      });
      expect(preview?.spillSamples).toBe(0);
      expect(preview).not.toHaveProperty('mask');
      checkReleased();
      const abort = new AbortController();
      expect(
        await solveBlackFill(request, {
          signal: abort.signal,
          onProgress: p => {
            if (p.best) abort.abort();
          }
        })
      ).toBeNull();
      checkReleased();
      await expect(
        solveBlackFill(request, {
          onVerified: () => {
            throw Error('preview failed');
          }
        })
      ).rejects.toThrow('preview failed');
      checkReleased();
    } finally {
      registered.mockRestore();
      released.mockRestore();
    }
  }, 30000);

  it('finds edges that a coarse grid misses and rejects moving their only covering stroke', async () => {
    const check = await validator(shape, request, tick);
    const stack = [tile(-6), tile(-5.98)];
    const verified = (await check(stack))!;
    const { counts, permits } = await criticalSamples(stack, verified, 32, tick);
    expect(counts[0]).toBeGreaterThan(0);
    expect(permits([stack[1]], 0, 1)).toBe(false);
    expect(permits([tile(-6, 0, 1.35)], 0, 2)).toBe(true);
  });

  it('rebuilds separated low-contribution egg rim patches without losing a covered sample', async () => {
    await ensureBlackFillWasm();
    const input = { ...request, draft: fillCases.egg, options: { ...request.options, targetCoverage: 0.99 } };
    const egg = analyzeShape(input.draft, 60);
    if (!egg) throw Error('invalid egg fixture');
    const pool = await materials(input, tick);
    const stack = restoreSeedStack(eggFullBudgetSeed, pool, input);
    const check = await validator(egg, input, tick);
    const initial = await check(stack);
    if (!initial) throw Error('invalid verified egg stack');
    const end = await compactLayout({ stack, verified: initial }, egg, pool, 32, tick, check, () => {});
    expect(end.stack.length).toBeLessThan(stack.length);
    expect(lossless(initial, end.verified)).toBe(true);
    expect(end.verified.result.coveredRatio).toBeGreaterThanOrEqual(initial.result.coveredRatio);
    expect(end.verified.result.referenceLayerCount).toBe(stack.length);
  }, 30000);

  it('plans a smaller initial egg and independently replays every published reduction', async () => {
    const draft = fillCases.egg;
    const input = { ...request, draft, options: { ...request.options, targetCoverage: 0.99 } };
    const history: BlackFillV2Result[] = [];
    const phases = new Set<string>();
    const result = await solveBlackFill(input, {
      onProgress: ({ best, phase }) => {
        if (phase === 'contour' || phase === 'patch' || phase === 'compact') {
          expect(history.length).toBeGreaterThan(0);
          phases.add(phase);
        }
        if (best && best !== history.at(-1)) history.push(best);
      }
    });
    expect([...phases]).toEqual(['contour', 'patch', 'compact']);
    expect(result).toBe(history.at(-1));
    const baseline = await solveBlackFill(input, { baselineV2: true });
    expect(result!.decorations.length).toBeLessThan(baseline!.decorations.length);
    expect(result!.referenceLayerCount).toBeGreaterThan(result!.decorations.length);
    expect(result!.coveredRatio).toBeGreaterThanOrEqual(baseline!.coveredRatio);
    const egg = analyzeShape(draft, 60)!;
    const { polygon, dump, extent } = egg;
    const grid = makeGrid(polygon, dump, Math.max(extent / 1280, Math.min(1 / 12, extent / 320)));
    const replay = (r: BlackFillV2Result) => {
      const image = renderDecorations(r.decorations, request.parts, request.atlas, grid.x, grid.y, grid.width, grid.height, grid.step);
      return grid.zone.map((z, i) => {
        const j = 4 * i,
          hi = Math.max(image[j], image[j + 1], image[j + 2]);
        return Number(z === 1 && image[j + 3] >= 245 && hi <= 32 && hi - Math.min(image[j], image[j + 1], image[j + 2]) <= 12);
      });
    };
    // The compact planner can win without a single deletion. Also exercise
    // the genuine post-layout compactor on the unmodified full-budget egg.
    const pool = await materials(input, tick);
    const stack = baseline!.decorations
      .slice()
      .reverse()
      .map(d => {
        const angle = (d.rotation * Math.PI) / 180;
        return {
          m: pool.find(m => m.part.code === d.code)!,
          x: d.x,
          y: d.y,
          sx: d.scaleX,
          sy: d.scaleY,
          deg: d.rotation,
          cos: Math.cos(angle),
          sin: Math.sin(angle)
        };
      });
    const validate = await validator(egg, input, tick);
    const verified = (await validate(stack))!;
    const reductions = [verified.result];
    await compactLayout({ stack, verified }, egg, pool, 32, tick, validate, layout => reductions.push(layout.verified.result));
    expect(reductions.length).toBeGreaterThan(1);
    for (const sequence of [history, reductions])
      for (let i = 1; i < sequence.length; i++) {
        const a = sequence[i - 1],
          b = sequence[i];
        expect(b.coveredRatio).toBeGreaterThanOrEqual(a.coveredRatio);
        if (b.decorations.length >= a.decorations.length) continue;
        const before = replay(a),
          after = replay(b);
        expect(before.some((black, j) => black && !after[j])).toBe(false);
        expect(b.originalLayerCount).toBe(a.originalLayerCount);
        expect(b.leakSamples).toBeLessThanOrEqual(a.leakSamples);
        expect(b.exposedSamples).toBeLessThanOrEqual(a.exposedSamples);
        expect(b.spillSamples).toBe(0);
      }
    // Includes the complete contour and patch passes plus both reduction replays.
  }, 180000);

  it.each(Object.entries(fillCases))('has valid target and pocket geometry for %s', (_, draft) => {
    expect(analyzeShape(draft, 60)?.radius).toBeGreaterThan(0);
  });
});
describe('V3.1 strict limits', () => {
  it('plans four independent sizes and handles very small limits', () => {
    expect(budgets(25)).toEqual([20, 22, 24, 25]);
    expect(budgets(1)).toEqual([1]);
  });
  it('never publishes an over-limit draft, including during stop and exact mode', async () => {
    for (const targetCoverage of [0.99, 1]) {
      let ready = false;
      const result = await solveBlackFill(
        { ...request, options: { ...request.options, targetCoverage, maxLayerCount: 10 } },
        {
          onProgress: p => {
            if (p.best) {
              expect(p.best.decorations.length).toBeLessThanOrEqual(10);
              ready = true;
            }
          },
          stop: () => ready
        }
      );
      expect(result?.decorations.length).toBeLessThanOrEqual(10);
    }
    expect(await solveBlackFill({ ...request, options: { ...request.options, maxLayerCount: 0 } })).toBeNull();
  }, 20000);
});
describe('V4 edge fitting', () => {
  it('finds a duplicate without removing a unique patch or mutating the input', async () => {
    const stack = [tile(6), tile(-5), tile(-5)];
    const slot = await weakestSlot(stack, shape, 32, tick);
    expect([1, 2]).toContain(slot);
    expect(stack).toHaveLength(3);
  });
  it('only scores legal poses and respects editor precision', async () => {
    const start = tile(-8);
    const score = (p: typeof start) => {
      expect(contained(p, shape)).toBe(true);
      return Math.abs(p.sx * p.sy);
    };
    const best = await slideAlongEdge(start, shape, score, tick, 41);
    expect(score(best)).toBeGreaterThan(score(start));
    expect(best.sx).toBeCloseTo(Number(best.sx.toFixed(4)), 7);
  });
});

it('ranks occluded strokes and only proposes contained gap repairs', async () => {
  const stack = [tile(0, 0, 0.4), tile(0)];
  const [hidden, visible] = await contributions(stack, shape, 32, tick);
  expect(hidden).toBe(0);
  expect(visible).toBeGreaterThan(0);
  const gaps = rimGaps(stack, shape, 32);
  expect(gaps.length).toBeGreaterThan(0);
  const poses = rimPoses(shape, gaps, [square], 42, 2000);
  expect(poses.length).toBeGreaterThan(0);
  expect(poses.every(p => contained(p, shape))).toBe(true);
});

it('validates local patch edits before accepting them and supports interruption', async () => {
  const check = await validator(shape, request, tick);
  const stack = [tile(0)];
  const before = (await check(stack))!;
  const fine = { ...shape, grid: before.grid };
  let attempts = 0;
  const reject = async (trial: typeof stack) => {
    attempts++;
    expect(trial).toHaveLength(1);
    expect(contained(trial[0], shape)).toBe(true);
    expect((await check(trial))!.result.coveredRatio).toBeGreaterThan(before.result.coveredRatio);
  };
  const kept = await patchFit(stack, fine, 32, tick, () => before.result, reject, 345, 1, 80);
  expect(attempts).toBeGreaterThan(0);
  expect(kept[0]).toBe(stack[0]);
  await expect(
    patchFit(
      stack,
      fine,
      32,
      () => {
        throw Error('interrupted');
      },
      () => before.result,
      reject,
      345
    )
  ).rejects.toThrow('interrupted');
});

it('keeps the full stack across batches and checks cancellation at the second batch', async () => {
  const check = await validator(shape, request, tick);
  const stack = Array.from({ length: 33 }, () => tile(0));
  const before = (await check(stack))!;
  let batches = 0;
  const kept = await patchFit(
    stack,
    { ...shape, grid: before.grid },
    32,
    (phase, n) => {
      expect(phase).toBe('patch');
      if (n === undefined) batches++;
      return undefined;
    },
    () => before.result,
    async trial => {
      expect(trial).toHaveLength(33);
    },
    345,
    1,
    1
  );
  expect(batches).toBe(2);
  expect(kept).toEqual(stack);
  batches = 0;
  await expect(
    patchFit(
      stack,
      { ...shape, grid: before.grid },
      32,
      (_, n) => {
        if (n === undefined && ++batches === 2) throw Error('cancel second batch');
        return undefined;
      },
      () => before.result,
      async () => {},
      345,
      1,
      1
    )
  ).rejects.toThrow('cancel second batch');
});

it('keeps the latest verified result through phase-only messages and isolates restarted sessions', async () => {
  const check = await validator(shape, request, tick);
  const best = (await check([tile(0)]))!.result;
  const workers: FakeWorker[] = [];
  class FakeWorker {
    constructor() {
      workers.push(this);
    }
    terminate = vi.fn();
    postMessage = vi.fn();
    onmessage = vi.fn();
    emit(phase: string, result: BlackFillV2Result | null) {
      this.onmessage({
        data: { type: 'progress', progress: { phase, best: result, pass: 1, layouts: 1, elapsedMs: 1 } }
      });
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
  try {
    const preview = vi.fn(),
      failure = vi.fn();
    const session = startBlackFillV2(request, preview, failure);
    workers[0].emit('verify', best);
    session.cancel();
    const next = startBlackFillV2(request, preview, failure);
    workers[0].emit('patch', best);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(session.stopAndApply()).toBeNull();
    expect(next.stopAndApply()).toBeNull();
    workers[1].emit('contour', best);
    workers[1].emit('patch', null);
    expect(preview.mock.lastCall?.[0].best).toBe(best);
    expect(next.stopAndApply()).toBe(best);
    expect(next.stopAndApply()).toBeNull();
    expect(workers.every(w => w.terminate.mock.calls.length === 1)).toBe(true);
    expect(failure).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('adapts the live Royal unlimited working window to pocket share, leaving caps and other modes intact', () => {
  const royal = {
    ...request,
    parts: filterPartOptionsByCamp('deco', 'royal'),
    options: { ...request.options, preferredLayerCount: Infinity }
  };
  const largePocket = analyzeShape(fillCases.concave, 60);
  const mediumPocket = analyzeShape(fillCases.irregular, 60);
  const smallPocket = analyzeShape(fillCases.hooked, 60);
  if (!largePocket || !mediumPocket || !smallPocket) throw Error('missing pocket geometry');
  expect(initialBlackWorkingBudget(royal, largePocket)).toBe(120);
  expect(initialBlackWorkingBudget(royal, mediumPocket)).toBe(80);
  expect(initialBlackWorkingBudget(royal, smallPocket)).toBe(40);
  expect(initialBlackWorkingBudget({ ...royal, parts: request.parts }, largePocket)).toBe(40);
  expect(initialBlackWorkingBudget({ ...royal, parts: filterPartOptionsByCamp('deco', 'civil') }, largePocket)).toBe(40);
  expect(initialBlackWorkingBudget({ ...royal, parts: [] }, largePocket)).toBe(40);
  expect(initialBlackWorkingBudget({ ...royal, underlay: [layer(tile(0), 0)] }, largePocket)).toBe(40);
  expect(initialBlackWorkingBudget({ ...royal, options: { ...royal.options, maxLayerCount: 50 } }, largePocket)).toBe(40);
  expect(initialBlackWorkingBudget({ ...royal, options: { ...royal.options, preferredLayerCount: 50, maxLayerCount: 50 } }, largePocket)).toBe(50);
  expect(initialBlackWorkingBudget(royal, largePocket, { baselineV2: true })).toBe(40);
  expect(initialBlackWorkingBudget(royal, largePocket, { graphOnly: true })).toBe(40);
  expect(initialBlackWorkingBudget(royal, largePocket, { variant: 'v3' })).toBe(40);
  expect(initialBlackWorkingBudget(royal, largePocket, { disableModel: true })).toBe(40);
});

it('publishes the final search result and allows an active repair to improve it', async () => {
  const check = await validator(shape, request, tick);
  const result = (await check([tile(0)]))!.result;
  const workers: FakeWorker[] = [];
  class FakeWorker {
    constructor() {
      workers.push(this);
    }
    terminate = vi.fn();
    postMessage = vi.fn();
    onmessage = vi.fn();
  }
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
  try {
    const preview = vi.fn();
    const session = startBlackFillV2(request, preview, vi.fn());
    const initial = { ...result, coveredRatio: 0.65 };
    const final = { ...result, coveredRatio: 0.7 };
    const repaired = { ...result, coveredRatio: 0.8 };
    workers[0].onmessage({
      data: {
        type: 'progress',
        progress: { phase: 'verify', best: initial, pass: 1, layouts: 1, elapsedMs: 1 }
      }
    });
    workers[0].onmessage({ data: { type: 'done', result: final } });
    expect(preview.mock.lastCall?.[0].best).toBe(final);
    expect(workers[1].terminate).not.toHaveBeenCalled();
    workers[1].onmessage({ data: { type: 'done', result: repaired } });
    expect(preview.mock.lastCall?.[0].best).toBe(repaired);
    expect(session.stopAndApply()).toBe(repaired);
    expect(workers.every(w => w.terminate.mock.calls.length === 1)).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the cost of the worst layer and skips empty redistribution dictionaries', async () => {
  const wasm = (await ensureBlackFillWasm())!;
  const stack = [tile(0), tile(5)];
  const grid = wasm.optPrepareSweep(shape, stack);
  const costs: number[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    wasm.optSetLayer(grid, i, 32, 65, 0);
    costs[i] = wasm.optEvalPose(grid, stack[i]);
    wasm.optCommitLayer(grid, stack[i]);
  }
  const cost = Math.min(...costs);
  expect(wasm.optRepackFindWorst(shape, stack, 32, 65)).toEqual({ index: costs.lastIndexOf(cost), cost });
  const inspect = vi.fn();
  expect(await redistribute([stack[0]], [], shape, 32, 1, tick, inspect)).toEqual([stack[0]]);
  expect(inspect).not.toHaveBeenCalled();
});
