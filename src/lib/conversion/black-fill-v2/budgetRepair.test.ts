import { spendBudget } from './budgetRepair';
import type { Material, Pose } from './types';
import { describe } from './materialGeometry';
import { analyzeShape, makeGrid } from './shapeAnalysis';
import { contained, place, composite } from './compositor';
import { measure } from './qualityValidator';
import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { filterPartOptionsByCamp } from '../../../data/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { outline } from '../../../test/blackFillFixtures';
import { solveBlackFill } from './solver';
import type { FillRequest } from './types';

const data = JSON.parse(readFileSync('src/test/blackBudget91.json', 'utf8'));
const parts = filterPartOptionsByCamp('deco', 'third');
const dumps = data.dumps.map((d: { pins: number[][] }, i: number) => outline(d.pins, 'd' + i));
const request: FillRequest = {
  draft: { target: outline(data.target.pins), dump: dumps[0], dumps, activeZone: 'target' },
  parts,
  atlas: decodePngFile('public/assets/gaf/decorations.png'),
  mode: 'repair',
  seedDecorations: data.decorations.rows.map(([code, x, y, scaleX, scaleY, rotation]: [string, number, number, number, number, number], i: number) => ({
    id: String(i),
    name: code,
    assetId: parts.find(p => p.code === code)!.id,
    code,
    x,
    y,
    scaleX,
    scaleY,
    rotation,
    visible: true,
    opacity: 1
  })),
  options: { preferredLayerCount: 120, maxLayerCount: 120, blackThreshold: 16, positionRange: 60, targetCoverage: 0.99 }
};
it('repairs the 91-layer black layout within 120 layers', async () => {
  const shape = analyzeShape(request.draft, 60)!;
  const grid = makeGrid(shape.polygon, shape.dumps!, 1 / 12);
  const stack = request
    .seedDecorations!.map((p, i) => {
      const m = describe(parts.find(a => a.code === p.code)!, request, 4)!;
      let pose = place(m, p, p.scaleX, p.scaleY, (p.rotation * Math.PI) / 180, { x: 0, y: 0 });
      // Diagnostic v1 rounds four-decimal scales to three. Recover only within that rounding interval.
      if (!contained(pose, shape)) {
        const choices = [];
        for (let a = -5; a <= 5; a++)
          for (let b = -5; b <= 5; b++) {
            const q = place(m, p, p.scaleX + a / 10000, p.scaleY + b / 10000, (p.rotation * Math.PI) / 180, {
              x: 0,
              y: 0
            });
            if (contained(q, shape)) choices.push({ q, d: a * a + b * b });
          }
        if (!choices.length) throw Error('cannot fit ' + i);
        pose = choices.sort((a, b) => a.d - b.d)[0].q;
        p.scaleX = pose.sx;
        p.scaleY = pose.sy;
      }
      return pose;
    })
    .reverse();
  const baseline = measure(composite(stack, grid), grid, 16);
  expect(baseline.coveredRatio).toBeCloseTo(0.981397, 5);
  const start = performance.now();
  const fullCap = process.env.BUDGET_BENCH === 'cap';
  const targetCoverage = fullCap ? 1 : request.options.targetCoverage;
  let reached = false;
  const trace = !!process.env.BUDGET_BENCH;
  const result = await solveBlackFill(
    { ...request, options: { ...request.options, targetCoverage } },
    {
      stop: () => reached && (!trace || fullCap),
      onBudgetTrial: e => {
        if (trace) process.stdout.write(JSON.stringify(e) + '\n');
      },
      onVerified: ({ result: r }) => {
        reached = fullCap ? r.decorations.length === 120 : r.coveredRatio >= targetCoverage;
        expect(r.visibleColorSamples).toBeLessThanOrEqual(2);
        if (trace) process.stdout.write([Math.round(performance.now() - start), r.decorations.length, r.coveredRatio, r.visibleColorSamples].join(' ') + '\n');
        expect(r.decorations.length).toBeLessThanOrEqual(120);
        expect([r.leakSamples, r.spillSamples, r.exposedSamples]).toEqual([0, 0, 0]);
      }
    }
  );
  expect(result!.coveredRatio).toBeGreaterThanOrEqual(0.99);
  expect(result!.decorations.length).toBeGreaterThan(91);
  if (fullCap) expect(result!.decorations).toHaveLength(120);
}, 120000);

// A single interior target sample isolates micro/combined repairs from the rim.
it.each([
  [255, 1, 1, false],
  [220, 1, 0, false],
  [220, 2, 2, false],
  [220, 1, 2, true]
] as const)('alpha %i with %i spare layers accepts %i', async (alpha, spare, expected, shift) => {
  const shape = analyzeShape(request.draft, 60)!;
  const grid = (shape.grid = { x: -6.5, y: -0.5, width: 1, height: 1, step: 0.1, total: 1, zone: new Uint8Array([1]) });
  const pool = [0, 1].map(
    i =>
      ({
        ...describe(parts.find(p => p.code === request.seedDecorations![i].code)!, request, 4)!,
        width: 1,
        height: 1,
        originX: -0.5,
        originY: -0.5,
        rgba: new Uint8Array([0, 0, 0, alpha]),
        hull: [
          { x: -1, y: -1 },
          { x: 1, y: -1 },
          { x: 1, y: 1 },
          { x: -1, y: 1 }
        ]
      }) satisfies Material
  );
  function layout(stack: Pose[]) {
    const mask = new Uint8Array(1);
    const metrics = measure(composite(stack, grid), grid, 16, mask);
    return {
      stack,
      verified: {
        grid,
        mask,
        result: { ...metrics, decorations: [], originalLayerCount: 0, backgroundLoss: 0, exposedSamples: 0 }
      }
    };
  }
  const seed = shift ? [place(pool[0], { x: -6.4, y: -0.45 }, 0.05, 0.05, 0, { x: 0, y: 0 })] : [];
  const cap = seed.length + spare;
  let best = layout(seed);
  await spendBudget(
    shape,
    pool,
    16,
    cap,
    1,
    () => undefined,
    () => best,
    async stack => {
      expect(stack.length).toBeLessThanOrEqual(cap);
      const next = layout(stack);
      if (next.verified.result.coveredRatio > best.verified.result.coveredRatio) best = next;
    }
  );
  expect(best.stack).toHaveLength(expected);
});
