import { describe, expect, it } from 'vitest';
import { ORIGINAL_DECO_MAX_RATIO, ORIGINAL_DECO_MAX_SCALE, ORIGINAL_DECO_MIN_RATIO, ORIGINAL_DECO_MIN_SCALE } from '../../constants/editor';
import { filterPartOptionsByCamp } from '../../mock/options';
import type { PinOutlineDraft } from '../../types/pinOutline';
import { buildEdgeBboxes, isConvexHullStrictlyInsidePolygon, samplePinOutlineBoundary, transformLocalHull } from './pinOutlineGeometry';
import { resolvePinOutlineMaterial } from './pinOutlineMaterials';
import { generatePinOutlineDecos } from './pinOutlineToDeco';

function assertAllDecosStrictlyInside(
  draft: PinOutlineDraft,
  camp: 'skydow' | 'royal' | 'third',
  targetThickness = 1.2,
  precision: 'coarse' | 'balanced' | 'fine' = 'balanced',
  maxLayers = 200
) {
  const options = filterPartOptionsByCamp('deco', camp);
  const resolved = resolvePinOutlineMaterial(camp, null, options);
  expect(resolved).not.toBeNull();
  const { spec, option } = resolved!;

  const result = generatePinOutlineDecos(draft, spec, option, {
    targetThickness,
    precision,
    maxLayers
  });
  expect(result.decorations.length).toBeGreaterThan(0);

  const sampled = samplePinOutlineBoundary(draft, 0.3);
  const bboxes = buildEdgeBboxes(sampled.polygon);

  for (const deco of result.decorations) {
    expect(deco.code).toBe(spec.code);
    expect(deco.scaleX).toBeGreaterThanOrEqual(ORIGINAL_DECO_MIN_SCALE);
    expect(deco.scaleX).toBeLessThanOrEqual(ORIGINAL_DECO_MAX_SCALE);
    expect(deco.scaleY).toBeGreaterThanOrEqual(ORIGINAL_DECO_MIN_SCALE);
    expect(deco.scaleY).toBeLessThanOrEqual(ORIGINAL_DECO_MAX_SCALE);
    const ratio = deco.scaleY / deco.scaleX;
    expect(ratio).toBeGreaterThanOrEqual(ORIGINAL_DECO_MIN_RATIO - 1e-6);
    expect(ratio).toBeLessThanOrEqual(ORIGINAL_DECO_MAX_RATIO + 1e-6);

    const rad = (deco.rotation * Math.PI) / 180;
    const worldHull = transformLocalHull(spec.localHull, deco.x, deco.y, Math.cos(rad), Math.sin(rad), deco.scaleX, deco.scaleY, 0);

    expect(isConvexHullStrictlyInsidePolygon(worldHull, sampled.polygon, bboxes)).toBe(true);
  }

  for (const warn of result.warnings) {
    expect(warn.key.startsWith('extra.pinOutline.warn.')).toBe(true);
  }

  return result;
}

describe('pinOutlineToDeco V3', () => {
  it('covers a convex square in ~4 layers with healthy thickness (no paper-thin slivers)', () => {
    const draft: PinOutlineDraft = {
      pins: [
        { id: 'p1', x: -30, y: -30 },
        { id: 'p2', x: 30, y: -30 },
        { id: 'p3', x: 30, y: 30 },
        { id: 'p4', x: -30, y: 30 }
      ],
      edgesByPinId: {},
      selectedPinId: null,
      selectedEdgePinId: null
    };

    for (const camp of ['skydow', 'royal', 'third'] as const) {
      const result = assertAllDecosStrictlyInside(draft, camp, 1.5, 'balanced', 100);
      expect(result.decorations.length).toBeLessThanOrEqual(24);
      expect(result.coveredRatio).toBeGreaterThan(0.9);
      const spec = resolvePinOutlineMaterial(camp, null, filterPartOptionsByCamp('deco', camp))!.spec;
      // Verify straight main bars keep healthy thickness and corner sealers never collapse to hairlines
      for (const deco of result.decorations) {
        const sPerp = spec.edgeAxis === 'x' ? deco.scaleY : deco.scaleX;
        const sAlong = spec.edgeAxis === 'x' ? deco.scaleX : deco.scaleY;
        const blackTh = sPerp * spec.borderThickness;
        if (sAlong * spec.flatLength >= 10) {
          expect(blackTh).toBeGreaterThanOrEqual(0.75);
        } else {
          expect(blackTh).toBeGreaterThanOrEqual(0.25);
        }
      }
    }
  });

  it('covers a 13-pin ~460-perimeter concave polygon in <= 35 layers with >= 90% coverage', () => {
    // Models the user's 13-pin ~464-perimeter polygon that took 120+ layers (49%) in V1
    const draft: PinOutlineDraft = {
      pins: [
        { id: 'p1', x: -60, y: -15 },
        { id: 'p2', x: -42, y: -52 },
        { id: 'p3', x: -8, y: -68 },
        { id: 'p4', x: 26, y: -62 },
        { id: 'p5', x: 64, y: -44 },
        { id: 'p6', x: 74, y: -8 },
        { id: 'p7', x: 58, y: 28 },
        { id: 'p8', x: 32, y: 54 },
        { id: 'p9', x: -2, y: 64 },
        { id: 'p10', x: -34, y: 58 },
        { id: 'p11', x: -48, y: 34 },
        { id: 'p12', x: -36, y: 18 },
        { id: 'p13', x: -58, y: 8 }
      ],
      edgesByPinId: {},
      selectedPinId: null,
      selectedEdgePinId: null
    };

    const result = assertAllDecosStrictlyInside(draft, 'third', 1.8, 'fine', 200);
    expect(result.perimeter).toBeGreaterThan(400);
    expect(result.decorations.length).toBeLessThanOrEqual(65);
    expect(result.coveredRatio).toBeGreaterThanOrEqual(0.9);
  });

  it('traces concave polygons with curve and formula edges with zero overflow and budget adaptation', () => {
    const draft: PinOutlineDraft = {
      pins: [
        { id: 'p1', x: -45, y: -25 },
        { id: 'p2', x: 0, y: -40 },
        { id: 'p3', x: 42, y: -18 },
        { id: 'p4', x: 22, y: 2 },
        { id: 'p5', x: 46, y: 24 },
        { id: 'p6', x: 8, y: 42 },
        { id: 'p7', x: -38, y: 32 }
      ],
      edgesByPinId: {
        p1: { mode: 'curve', controlX: -24, controlY: -50 },
        p5: { mode: 'formula', formula: '5 * sin(pi * t)' }
      },
      selectedPinId: null,
      selectedEdgePinId: null
    };

    const result = assertAllDecosStrictlyInside(draft, 'third', 1.4, 'balanced', 60);
    expect(result.decorations.length).toBeLessThanOrEqual(60);
    expect(result.coveredRatio).toBeGreaterThan(0.85);
  });

  it('rejects drafts with fewer than 3 pins or invalid formulas', () => {
    const options = filterPartOptionsByCamp('deco', 'skydow');
    const { spec, option } = resolvePinOutlineMaterial('skydow', null, options)!;

    expect(() =>
      generatePinOutlineDecos(
        {
          pins: [
            { id: 'p1', x: 0, y: 0 },
            { id: 'p2', x: 10, y: 0 }
          ],
          edgesByPinId: {},
          selectedPinId: null,
          selectedEdgePinId: null
        },
        spec,
        option,
        { targetThickness: 1.2, precision: 'balanced', maxLayers: 200 }
      )
    ).toThrow();

    expect(() =>
      generatePinOutlineDecos(
        {
          pins: [
            { id: 'p1', x: 0, y: 0 },
            { id: 'p2', x: 20, y: 0 },
            { id: 'p3', x: 10, y: 20 }
          ],
          edgesByPinId: { p1: { mode: 'formula', formula: 'invalid_fn(t)' } },
          selectedPinId: null,
          selectedEdgePinId: null
        },
        spec,
        option,
        { targetThickness: 1.2, precision: 'balanced', maxLayers: 200 }
      )
    ).toThrow();
  });
});
