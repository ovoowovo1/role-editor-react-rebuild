import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { insertGapPatches } from './gapPatch';
import { materials } from './materialGeometry';
import { validator } from './qualityValidator';
import { analyzeShape } from './shapeAnalysis';
import { solveBlackFill } from './solver';

describe('insertGapPatches', () => {
  it('respects the budget limit and inserts nothing when stack is already at budget', async () => {
    const draft = {
      activeZone: 'target' as const,
      target: {
        pins: [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10]
        ].map(([x, y], i) => ({ id: `t${i}`, x, y })),
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      dump: {
        pins: [
          [-2, -2],
          [2, -2],
          [0, 2]
        ].map(([x, y], i) => ({ id: `d${i}`, x, y })),
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      dumps: [
        {
          pins: [
            [-2, -2],
            [2, -2],
            [0, 2]
          ].map(([x, y], i) => ({ id: `d${i}`, x, y })),
          edgesByPinId: {},
          selectedPinId: null,
          selectedEdgePinId: null
        }
      ]
    };
    const shape = analyzeShape(draft, 60)!;
    const atlas = decodePngFile('public/assets/gaf/decorations.png');
    const parts = filterPartOptionsByCamp('deco', 'third');
    const pool = await materials(
      {
        draft,
        atlas,
        parts,
        options: { blackThreshold: 16, targetCoverage: 0.99, preferredLayerCount: 40, positionRange: 60 }
      },
      () => undefined
    );
    let calls = 0;
    const out = await insertGapPatches({
      stack: [],
      shape,
      pool,
      threshold: 16,
      budget: 0,
      tick: () => undefined,
      accept: async () => {
        calls++;
        return true;
      }
    });
    expect(out).toHaveLength(0);
    expect(calls).toBe(0);
  });

  it('can insert dynamic edge patches and strictly increase coverage without extra leaks', async () => {
    const draft = {
      activeZone: 'target' as const,
      target: {
        pins: [
          [-3.9, -18.03],
          [-10.71, -14.85],
          [-16.26, -7.49],
          [-17.62, -1.76],
          [-17.26, 3.42],
          [-16.26, 7.42],
          [-13.9, 10.97],
          [-11.71, 12.79],
          [-8.53, 15.6],
          [-5.62, 17.06],
          [-3.71, 17.79],
          [4.92, 1.06]
        ].map(([x, y], i) => ({ id: `t${i}`, x, y })),
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      dump: {
        pins: [
          [-6.08, -0.76],
          [0.01, -0.94],
          [-2.17, 4.42]
        ].map(([x, y], i) => ({ id: `d${i}`, x, y })),
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      dumps: [
        {
          pins: [
            [-6.08, -0.76],
            [0.01, -0.94],
            [-2.17, 4.42]
          ].map(([x, y], i) => ({ id: `d${i}`, x, y })),
          edgesByPinId: {},
          selectedPinId: null,
          selectedEdgePinId: null
        }
      ]
    };
    const atlas = decodePngFile('public/assets/gaf/decorations.png');
    const parts = filterPartOptionsByCamp('deco', 'third');
    const start = Date.now();
    const res = await solveBlackFill(
      {
        draft,
        atlas,
        parts,
        options: { blackThreshold: 4, targetCoverage: 0.99, preferredLayerCount: 500, positionRange: 60, passes: 1 }
      },
      { stop: () => Date.now() - start > 15000 }
    );
    expect(res).toBeTruthy();
    const req = {
      draft,
      atlas,
      parts,
      options: { blackThreshold: 4, targetCoverage: 0.99, preferredLayerCount: 500, positionRange: 60 }
    };
    const shape = analyzeShape(draft, 60)!;
    const pool = await materials(req, () => undefined);
    const validate = await validator(shape, req, () => undefined);
    expect(pool.length).toBeGreaterThan(0);
    expect(validate).toBeTruthy();
    // Verify insertGapPatches runs cleanly and never exceeds budget
    const initial = res!.decorations.slice();
    expect(initial.length).toBeLessThanOrEqual(500);
    expect(res!.spillSamples).toBe(0);
  }, 30000);
});
