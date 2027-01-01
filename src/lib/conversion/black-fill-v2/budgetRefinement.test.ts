import { expect, it, vi } from 'vitest';
import { filterPartOptionsByCamp } from '../../../data/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { canRefineResumedBlackBudget, canReuseIndependentBudgetRefinement, createBudgetRefiner } from './budgetRefinement';
import { buildFineOptShape } from './cleanRebuild';
import seed from './fixtures/royalBlackBudgetSeed.json';
import thirdHighSeed from './fixtures/thirdBlackHighBudgetSeed.json';
import { materials } from './materialGeometry';
import { createVerifier, posesMayOverlap } from './precision';
import { noExtraArtifacts, visibleCount } from './qualityValidator';
import { analyzeShape } from './shapeAnalysis';
import { restoreSeedStack } from './solver';
import type { FillRequest } from './types';
import { ensureBlackFillWasm, getBlackFillWasmSync } from './wasmKernel';

it('expands a real full-budget Royal layout without adding layers or visible artifacts', async () => {
  const request: FillRequest = {
    draft: seed.draft as FillRequest['draft'],
    options: seed.options,
    atlas: decodePngFile('public/assets/gaf/decorations.png'),
    parts: filterPartOptionsByCamp('deco', 'royal')
  };
  await ensureBlackFillWasm();
  const shape = analyzeShape(request.draft, request.options.positionRange);
  if (!shape) throw Error('missing seed geometry');
  const pool = await materials(request, () => undefined);
  const verifier = createVerifier(request, shape, 128, pool, async () => {});
  const initial = await verifier.checkSeed(restoreSeedStack(seed.decorations, pool, request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.stack).toHaveLength(40);
  const refiner = createBudgetRefiner(await buildFineOptShape(request, shape, 160), 16, 0.05);
  let best = initial;
  let improved = 0;
  const acceptedIndices: number[] = [];
  const acceptedCoverage: number[] = [];
  for (let i = 0; i < 24 && improved < 3; i++) {
    const trial = refiner(best);
    if (!trial) break;
    expect(trial).toHaveLength(40);
    expect(trial.filter((p, j) => p !== best.stack[j])).toHaveLength(1);
    expect(trial.every(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) >= 0.05)).toBe(true);
    const checked = await verifier.check(trial, best);
    if (
      typeof checked === 'string' ||
      !noExtraArtifacts(best.result, checked.result) ||
      visibleCount(checked.result) > visibleCount(best.result) ||
      checked.result.coveredRatio <= best.result.coveredRatio
    )
      continue;
    acceptedIndices.push(trial.findIndex((p, j) => p !== best.stack[j]));
    acceptedCoverage.push(checked.result.coveredRatio);
    best = checked;
    improved++;
  }
  expect(improved).toBeGreaterThan(0);
  // Reference trajectory captured from the original WASM on this exact
  // seed. Skipping duplicate contour transforms must not change ranking.
  expect(acceptedIndices).toEqual([23, 8, 0]);
  expect(acceptedCoverage).toEqual([0.6935460720071965, 0.7000988768197635, 0.7054268352211842]);
  expect(best.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.005);
  expect(best.result.spillSamples).toBe(0);
  expect(best.result.leakSamples).toBe(0);
  expect(visibleCount(best.result)).toBe(0);
  expect(initial.result.decorations).toHaveLength(40);
}, 30000);

it('refines an already high-coverage Third egg without adding layers or artifacts', async () => {
  const request: FillRequest = {
    draft: thirdHighSeed.draft as FillRequest['draft'],
    options: thirdHighSeed.options,
    atlas: decodePngFile('public/assets/gaf/decorations.png'),
    parts: filterPartOptionsByCamp('deco', 'third')
  };
  await ensureBlackFillWasm();
  const shape = analyzeShape(request.draft, request.options.positionRange);
  if (!shape) throw Error('missing high-coverage egg geometry');
  const pool = await materials(request, () => undefined);
  const verifier = createVerifier(request, shape, 128, pool, async () => {});
  const initial = await verifier.checkSeed(restoreSeedStack(thirdHighSeed.decorations, pool, request));
  if (typeof initial === 'string') throw Error(initial);
  expect(initial.stack).toHaveLength(64);
  expect(initial.result.coveredRatio).toBeGreaterThan(0.9);
  const refiner = createBudgetRefiner(await buildFineOptShape(request, shape, 160), 16, 0.05);
  let best = initial;
  let improved = 0;
  for (let i = 0; i < 16 && improved < 4; i++) {
    const trial = refiner(best);
    if (!trial) break;
    expect(trial).toHaveLength(64);
    const checked = await verifier.check(trial, best);
    if (
      typeof checked === 'string' ||
      checked.result.coveredRatio <= best.result.coveredRatio ||
      !noExtraArtifacts(best.result, checked.result) ||
      visibleCount(checked.result) > visibleCount(best.result)
    )
      continue;
    best = checked;
    improved++;
  }
  expect(improved).toBe(4);
  expect(best.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.004);
  expect(best.result.spillSamples).toBe(0);
  expect(best.result.leakSamples).toBeLessThanOrEqual(initial.result.leakSamples);
  expect(visibleCount(best.result)).toBeLessThanOrEqual(visibleCount(initial.result));
}, 60000);

it('only enables high-budget refinement for resumed full Black layouts without underlay', () => {
  const request = { options: thirdHighSeed.options };
  expect(canRefineResumedBlackBudget(request, true, 64, 0.904)).toBe(true);
  expect(canRefineResumedBlackBudget(request, false, 64, 0.904)).toBe(false);
  expect(canRefineResumedBlackBudget(request, true, 63, 0.904)).toBe(false);
  expect(canRefineResumedBlackBudget(request, true, 64, 0.899)).toBe(false);
  expect(canRefineResumedBlackBudget(request, true, 64, 0.97)).toBe(false);
  expect(canRefineResumedBlackBudget({ options: { ...request.options, maxLayerCount: 101 } }, true, 101, 0.92)).toBe(false);
  expect(canRefineResumedBlackBudget({ ...request, whiteCamp: 'third' }, true, 64, 0.904)).toBe(false);
  expect(canRefineResumedBlackBudget({ ...request, underlay: thirdHighSeed.decorations as FillRequest['underlay'] }, true, 64, 0.904)).toBe(false);
});

it('reuses only independent ranked proposals on a verified clean resumed full-budget layout', async () => {
  const request: FillRequest = {
    draft: thirdHighSeed.draft as FillRequest['draft'],
    options: thirdHighSeed.options,
    atlas: decodePngFile('public/assets/gaf/decorations.png'),
    parts: filterPartOptionsByCamp('deco', 'third')
  };
  await ensureBlackFillWasm();
  const shape = analyzeShape(request.draft, request.options.positionRange);
  if (!shape) throw Error('missing high-coverage egg geometry');
  const pool = await materials(request, () => undefined);
  const verifier = createVerifier(request, shape, 128, pool, async () => {});
  const initial = await verifier.checkSeed(restoreSeedStack(thirdHighSeed.decorations, pool, request));
  if (typeof initial === 'string') throw Error(initial);
  const maxLeakRatio = request.options.maxLeakRatio ?? 0.0002;
  expect(canReuseIndependentBudgetRefinement(initial.result, maxLeakRatio)).toBe(true);
  expect(canReuseIndependentBudgetRefinement({ ...initial.result, leakSamples: 1 }, maxLeakRatio)).toBe(false);
  expect(canReuseIndependentBudgetRefinement({ ...initial.result, visibleColorSamples: 1000000 }, maxLeakRatio)).toBe(false);
  expect(canReuseIndependentBudgetRefinement({ ...initial.result, verification: undefined }, maxLeakRatio)).toBe(false);
  const p = initial.stack[0];
  expect(posesMayOverlap(p, p)).toBe(true);
  expect(posesMayOverlap(p, { ...p, x: p.x + 1000 })).toBe(false);
  const coarse = await buildFineOptShape(request, shape, 160);
  const wasm = getBlackFillWasmSync();
  if (!wasm) throw Error('missing WASM kernel');
  const sweep = vi.spyOn(wasm, 'optPrepareSweep');
  try {
    const refiner = createBudgetRefiner(coarse, 16, 0.05, true);
    let best = initial;
    let accepted = 0;
    for (let i = 0; i < 32 && accepted < 8; i++) {
      const trial = refiner(best);
      if (!trial) break;
      expect(trial).toHaveLength(initial.stack.length);
      expect(trial.filter((pose, j) => pose !== best.stack[j])).toHaveLength(1);
      const checked = await verifier.check(trial, best);
      if (
        typeof checked === 'string' ||
        checked.result.coveredRatio <= best.result.coveredRatio ||
        !noExtraArtifacts(best.result, checked.result) ||
        visibleCount(checked.result) > visibleCount(best.result)
      )
        continue;
      best = checked;
      accepted++;
    }
    expect(accepted).toBe(8);
    expect(sweep.mock.calls.length).toBeLessThan(accepted);
    expect(best.result.coveredRatio).toBeGreaterThan(initial.result.coveredRatio + 0.004);
    expect(best.result.spillSamples).toBe(0);
    expect(best.result.leakSamples).toBe(0);
    expect(visibleCount(best.result)).toBeLessThanOrEqual(visibleCount(initial.result));
  } finally {
    sweep.mockRestore();
  }
}, 60000);

it('expands an anchored edge on a resumed Royal polygon with the same layer count and exact artifact floor', async () => {
  const { canUseAnchoredBudgetRefinement } = await import('./budgetRefinement');
  const request: FillRequest = {
    draft: seed.draft as FillRequest['draft'],
    options: seed.options,
    atlas: decodePngFile('public/assets/gaf/decorations.png'),
    parts: filterPartOptionsByCamp('deco', 'royal')
  };
  await ensureBlackFillWasm();
  const shape = analyzeShape(request.draft, request.options.positionRange);
  if (!shape) throw Error('missing Royal polygon');
  const pool = await materials(request, () => undefined);
  const verifier = createVerifier(request, shape, 128, pool, async () => {});
  const initial = await verifier.checkSeed(restoreSeedStack(seed.decorations, pool, request));
  if (typeof initial === 'string') throw Error(initial);
  expect(canUseAnchoredBudgetRefinement(request, true, initial.stack, initial.result.coveredRatio)).toBe(true);
  expect(canUseAnchoredBudgetRefinement(request, false, initial.stack, initial.result.coveredRatio)).toBe(false);
  expect(
    canUseAnchoredBudgetRefinement({ ...request, draft: thirdHighSeed.draft as FillRequest['draft'] }, true, initial.stack, initial.result.coveredRatio)
  ).toBe(false);
  expect(
    canUseAnchoredBudgetRefinement({ ...request, options: { ...request.options, maxLayerCount: 20 } }, true, initial.stack, initial.result.coveredRatio)
  ).toBe(false);
  expect(canUseAnchoredBudgetRefinement(request, true, initial.stack, 0.9)).toBe(false);
  expect(canUseAnchoredBudgetRefinement({ ...request, whiteCamp: 'royal' }, true, initial.stack, initial.result.coveredRatio)).toBe(false);
  const coarse = await buildFineOptShape(request, shape, 160);
  const run = async (anchored: boolean) => {
    const refine = createBudgetRefiner(coarse, 16, 0.05, false, anchored);
    let best = initial;
    for (let i = 0; i < 12; i++) {
      const trial = refine(best);
      if (!trial) break;
      expect(trial).toHaveLength(initial.stack.length);
      const checked = await verifier.check(trial, best);
      if (
        typeof checked === 'string' ||
        checked.result.coveredRatio <= best.result.coveredRatio ||
        !noExtraArtifacts(best.result, checked.result) ||
        visibleCount(checked.result) > visibleCount(best.result)
      )
        continue;
      best = checked;
    }
    return best;
  };
  const baseline = await run(false);
  const after = await run(true);
  expect(after.stack).toHaveLength(40);
  expect(after.result.coveredRatio).toBeGreaterThan(baseline.result.coveredRatio + 0.005);
  expect(after.result.spillSamples).toBe(0);
  expect(noExtraArtifacts(initial.result, after.result)).toBe(true);
  expect(visibleCount(after.result)).toBe(0);
}, 60000);
