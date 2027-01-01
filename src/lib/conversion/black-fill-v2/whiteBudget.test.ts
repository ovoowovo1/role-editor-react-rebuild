import { expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../../../data/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { place } from './compositor';
import { describe } from './materialGeometry';
import { pocketRequest } from './pocketFixture';
import { analyzeShape, makeGrid } from './shapeAnalysis';
import { pocketExtensions, repairWhiteBudget, type WhiteTrial, whiteFrontier } from './whiteBudget';
import { verifyWhiteTs } from './whiteFill';
import { measureWhiteContour, whiteSpec } from './whiteFillGeometry';

const request = pocketRequest(decodePngFile('public/assets/gaf/decorations.png'), filterPartOptionsByCamp('deco', 'third'));
const shape = analyzeShape(request.draft, 60)!;
const grid = makeGrid(shape.polygon, shape.dumps!, 1 / 12);
const spec = { ...whiteSpec(true, 16), pivot: { x: 0, y: 0 } };
// An opaque square isolates patch geometry from the real atlas's coloured tail.
const m = {
  ...describe(request.parts.find(p => p.code === 'third_deco_45')!, request, 0)!,
  width: 4,
  height: 4,
  originX: -2,
  originY: -2,
  rgba: new Uint8Array(64).fill(255),
  hull: [
    { x: -2.5, y: -2.5 },
    { x: 2.5, y: -2.5 },
    { x: 2.5, y: 2.5 },
    { x: -2.5, y: 2.5 }
  ]
};
const base = place(m, { x: -4, y: 0 }, 0.5, 0.5, 0, spec.pivot);
const initial = verifyWhiteTs([base], grid, 16, true)!;

it('interleaves frontier samples from both pockets', () => {
  const front = whiteFrontier(shape, grid, new Uint8Array(grid.zone.length), 1);
  expect(front[0].y * front[1].y).toBeLessThan(0);
});

it.each(['edge', 'micro', 'pair', 'shift'] as const)('verifies a %s patch within its layer budget', strategy => {
  const cap = strategy === 'pair' ? 3 : 2;
  let accepted: WhiteTrial | undefined;
  repairWhiteBudget(
    [base],
    shape,
    grid,
    initial.mask,
    spec,
    16,
    cap,
    1,
    () => false,
    (stack, kind) => {
      expect(stack.length).toBeLessThanOrEqual(cap);
      if (kind !== strategy) return false;
      const v = verifyWhiteTs(stack, grid, 16, true);
      if (!v || v.best.coveredRatio <= initial.best.coveredRatio) return false;
      expect(v.best.leakSamples + v.best.spillSamples).toBe(0);
      expect(stack.length).toBe(cap);
      accepted = kind;
      return true;
    }
  );
  expect(accepted).toBe(strategy);
});

it('reclaims an fully hidden layer then spends the last slot on new coverage', () => {
  const stack = [place(m, { x: -4, y: 0 }, 0.1, 0.1, 0, spec.pivot), base];
  const before = verifyWhiteTs(stack, grid, 16, true)!;
  const kinds: WhiteTrial[] = [];
  for (let i = 0; i < 2; i++) {
    repairWhiteBudget(
      stack,
      shape,
      grid,
      before.mask,
      spec,
      16,
      2,
      i,
      () => false,
      (trial, kind) => {
        const v = verifyWhiteTs(trial, grid, 16, true);
        if (!v || v.best.coveredRatio < before.best.coveredRatio) return false;
        stack.splice(0, stack.length, ...trial);
        kinds.push(kind);
        return true;
      }
    );
  }
  expect(kinds).toEqual(['recycle', 'edge']);
  expect(stack.length).toBe(2);
  expect(verifyWhiteTs(stack, grid, 16, true)!.best.coveredRatio).toBeGreaterThan(before.best.coveredRatio);
});

it('does not publish a trial after cancellation', () => {
  repairWhiteBudget(
    [base],
    shape,
    grid,
    initial.mask,
    spec,
    16,
    2,
    0,
    () => true,
    () => {
      throw Error('cancelled');
    }
  );
});

it('keeps an isolated single-sample gap surrounded by white', () => {
  const mask = new Uint8Array(grid.zone.length).fill(1);
  const i = grid.zone.findIndex((z, j) => z === 1 && initial.mask[j] === 1);
  expect(i).toBeGreaterThan(0);
  mask[i] = 2;
  const front = whiteFrontier(shape, grid, mask, 1);
  expect(front).toHaveLength(1);
  const proposed: number[] = [];
  repairWhiteBudget(
    [base],
    shape,
    grid,
    mask,
    spec,
    16,
    2,
    1,
    () => false,
    (trial, kind) => {
      if (kind !== 'micro') return false;
      const v = verifyWhiteTs([trial[0]], grid, 16, true);
      if (!v || !(v.mask[i] & 1)) return false;
      proposed.push(i);
      return true;
    }
  );
  expect(proposed).toEqual([i]);
});

it('offers useful real atlas branches from both pockets without mutating the full stack', async () => {
  const material = describe(request.parts.find(p => p.code === 'third_deco_45')!, request, 0)!;
  const contour = measureWhiteContour(material, 16)!;
  const seed = place(material, shape.focus, 0.04, 0.04, 0, contour.center);
  const stack = Array(48).fill(seed);
  const sides = new Set<number>();
  const { ensureBlackFillWasm } = await import('./wasmKernel');
  const wasm = await ensureBlackFillWasm();
  const mask = new Uint8Array(grid.zone.length),
    cells = mask.slice();
  pocketExtensions(
    stack,
    shape,
    grid,
    mask.slice(),
    { ...whiteSpec(true, 16), contour },
    48,
    16,
    () => sides.size === 2,
    run => (wasm ? !!wasm.validateWhiteStack(run, grid, 16, 1, mask, cells) : !!verifyWhiteTs(run, grid, 16, true)),
    trial => {
      expect(trial.length).toBeLessThanOrEqual(48);
      const run = trial.filter(p => p !== seed);
      const v = verifyWhiteTs(run, grid, 16, true);
      expect(v!.best.coveredRatio).toBeGreaterThan(0);
      expect(v!.best.spillSamples).toEqual(0);
      sides.add(Math.sign(run.at(-1)!.y));
      return false;
    }
  );
  expect(sides).toEqual(new Set([-1, 1]));
  expect(stack.every(p => p === seed)).toBe(true);
}, 20000);
