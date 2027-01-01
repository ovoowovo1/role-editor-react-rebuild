import { describe, expect, it } from 'vitest';
import type { PinOutlineDraft } from '../../types/pinOutline';
import {
  buildEdgeBboxes,
  isConvexHullStrictlyInsidePolygon,
  isEllipseStrictlyInsidePolygon,
  pointInPolygon,
  samplePinOutlineBoundary,
  simplifyPolylineDouglasPeucker
} from './pinOutlineGeometry';

describe('pinOutlineGeometry', () => {
  it('normalizes CCW and CW pin loops to positive signed area', () => {
    const cwDraft: PinOutlineDraft = {
      pins: [
        { id: 'p1', x: -20, y: -20 },
        { id: 'p2', x: 20, y: -20 },
        { id: 'p3', x: 20, y: 20 },
        { id: 'p4', x: -20, y: 20 }
      ],
      edgesByPinId: {},
      selectedPinId: null,
      selectedEdgePinId: null
    };
    const ccwDraft: PinOutlineDraft = {
      ...cwDraft,
      pins: [...cwDraft.pins].reverse()
    };

    const cw = samplePinOutlineBoundary(cwDraft, 2);
    const ccw = samplePinOutlineBoundary(ccwDraft, 2);
    expect(cw.isClosed).toBe(true);
    expect(ccw.isClosed).toBe(true);
    expect(cw.wasReversed).toBe(false);
    expect(ccw.wasReversed).toBe(true);
    expect(cw.signedArea).toBeCloseTo(1600, 1);
    expect(ccw.signedArea).toBeCloseTo(1600, 1);
  });

  it('anchors non-zero formula endpoints smoothly to the pins', () => {
    const draft: PinOutlineDraft = {
      pins: [
        { id: 'p1', x: 0, y: 0 },
        { id: 'p2', x: 30, y: 0 },
        { id: 'p3', x: 15, y: 30 }
      ],
      edgesByPinId: {
        p1: { mode: 'formula', formula: '5 * cos(2 * pi * t)' }
      },
      selectedPinId: null,
      selectedEdgePinId: null
    };
    const sampled = samplePinOutlineBoundary(draft, 1);
    expect(sampled.endpointShiftedEdgeIds).toEqual(['p1']);
    const edge = sampled.edges[0];
    expect(edge.points[0].x).toBeCloseTo(0, 5);
    expect(edge.points[0].y).toBeCloseTo(0, 5);
    expect(edge.points[edge.points.length - 1].x).toBeCloseTo(30, 5);
    expect(edge.points[edge.points.length - 1].y).toBeCloseTo(0, 5);
  });

  it('simplifies dense polylines via Douglas-Peucker while preserving endpoints', () => {
    const linePts = Array.from({ length: 20 }, (_, i) => ({ x: i * 2, y: 0 }));
    const simplified = simplifyPolylineDouglasPeucker(linePts, 0.2);
    expect(simplified).toEqual([
      { x: 0, y: 0 },
      { x: 38, y: 0 }
    ]);

    const archPts = Array.from({ length: 21 }, (_, i) => {
      const t = i / 20;
      return { x: t * 40, y: Math.sin(Math.PI * t) * 10 };
    });
    const simplifiedArch = simplifyPolylineDouglasPeucker(archPts, 0.5);
    expect(simplifiedArch.length).toBeGreaterThan(2);
    expect(simplifiedArch.length).toBeLessThan(10);
    expect(simplifiedArch[0]).toEqual(archPts[0]);
    expect(simplifiedArch[simplifiedArch.length - 1]).toEqual(archPts[archPts.length - 1]);
  });

  it('verifies exact convex hull and ellipse containment on concave L-shaped polygons', () => {
    const lShape = [
      { x: 0, y: 0 },
      { x: 40, y: 0 },
      { x: 40, y: 15 },
      { x: 15, y: 15 },
      { x: 15, y: 40 },
      { x: 0, y: 40 }
    ];
    const bboxes = buildEdgeBboxes(lShape);

    expect(pointInPolygon(7, 7, lShape)).toBe(true);
    expect(pointInPolygon(25, 25, lShape)).toBe(false);

    // Fits comfortably inside top arm
    const insideRect = [
      { x: 2, y: 2 },
      { x: 38, y: 2 },
      { x: 38, y: 13 },
      { x: 2, y: 13 }
    ];
    expect(isConvexHullStrictlyInsidePolygon(insideRect, lShape, bboxes)).toBe(true);

    // Cuts across concave corner into cutout (25, 25)
    const crossingRect = [
      { x: 4, y: 4 },
      { x: 36, y: 4 },
      { x: 36, y: 12 },
      { x: 4, y: 36 }
    ];
    expect(isConvexHullStrictlyInsidePolygon(crossingRect, lShape, bboxes)).toBe(false);

    // Touches top boundary y = 0 -> rejected (strictly inside)
    const touchingRect = [
      { x: 5, y: 0 },
      { x: 30, y: 0 },
      { x: 30, y: 10 },
      { x: 5, y: 10 }
    ];
    expect(isConvexHullStrictlyInsidePolygon(touchingRect, lShape, bboxes)).toBe(false);

    expect(isEllipseStrictlyInsidePolygon(20, 7.5, 1, 0, 15, 6, lShape, bboxes)).toBe(true);
    expect(isEllipseStrictlyInsidePolygon(12, 12, 1, 0, 10, 10, lShape, bboxes)).toBe(false);
  });
});
