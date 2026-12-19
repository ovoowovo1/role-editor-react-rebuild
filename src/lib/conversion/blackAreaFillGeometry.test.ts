import { describe, expect, it } from 'vitest';
import type { PinOutlineDraft } from '../../types/pinOutline';
import { clampPointInsidePolygon, validateDumpInsideTarget, validateDumpsInsideTarget } from './blackAreaFillGeometry';
import { pointInPolygon } from './pinOutlineGeometry';

function makeRect(prefix: string, x0: number, y0: number, x1: number, y1: number): PinOutlineDraft {
  return {
    pins: [
      { id: `${prefix}1`, x: x0, y: y0 },
      { id: `${prefix}2`, x: x1, y: y0 },
      { id: `${prefix}3`, x: x1, y: y1 },
      { id: `${prefix}4`, x: x0, y: y1 }
    ],
    edgesByPinId: {},
    selectedPinId: null,
    selectedEdgePinId: null
  };
}

describe('blackAreaFillGeometry', () => {
  it('accepts a dump polygon strictly inside the target polygon', () => {
    const target = makeRect('t', -60, -60, 60, 60);
    const dump = makeRect('d', -20, -20, 20, 20);
    const res = validateDumpInsideTarget(target, dump);

    expect(res.targetClosed).toBe(true);
    expect(res.dumpClosed).toBe(true);
    expect(res.isContained).toBe(true);
    expect(res.outOfBoundsPinIds.size).toBe(0);
    expect(res.outOfBoundsEdgePinIds.size).toBe(0);
  });

  it('flags out-of-bounds dump pins and edges when a pin extends outside target', () => {
    const target = makeRect('t', -40, -40, 40, 40);
    const dump = makeRect('d', 10, -10, 55, 10);
    const res = validateDumpInsideTarget(target, dump);

    expect(res.isContained).toBe(false);
    expect(res.outOfBoundsPinIds.has('d2')).toBe(true);
    expect(res.outOfBoundsPinIds.has('d3')).toBe(true);
    expect(res.outOfBoundsPinIds.has('d1')).toBe(false);
    expect(res.outOfBoundsEdgePinIds.size).toBeGreaterThan(0);
  });

  it('flags curved dump edges that bulge outside target even when all pins are inside', () => {
    const target = makeRect('t', -40, -40, 40, 40);
    const dump: PinOutlineDraft = {
      ...makeRect('d', -10, -10, 30, 10),
      edgesByPinId: {
        d2: { mode: 'curve', controlX: 70, controlY: 0 }
      }
    };
    const res = validateDumpInsideTarget(target, dump);

    expect(res.outOfBoundsPinIds.size).toBe(0);
    expect(res.outOfBoundsEdgePinIds.has('d2')).toBe(true);
    expect(res.isContained).toBe(false);
  });

  it('propagates formula edge errors and blocks containment for target and dump zones', () => {
    const target: PinOutlineDraft = {
      ...makeRect('t', -60, -60, 60, 60),
      edgesByPinId: {
        t1: { mode: 'formula', formula: 'invalid((' }
      }
    };
    const dump = makeRect('d', -20, -20, 20, 20);
    const targetRes = validateDumpInsideTarget(target, dump);

    expect(targetRes.targetEdgeErrors.t1).toBeTruthy();
    expect(Object.keys(targetRes.dumpEdgeErrors)).toHaveLength(0);
    expect(targetRes.isContained).toBe(false);

    const validTarget = makeRect('t', -60, -60, 60, 60);
    const badDump: PinOutlineDraft = {
      ...makeRect('d', -20, -20, 20, 20),
      edgesByPinId: {
        d1: { mode: 'formula', formula: 'invalid((' }
      }
    };
    const dumpRes = validateDumpInsideTarget(validTarget, badDump);

    expect(Object.keys(dumpRes.targetEdgeErrors)).toHaveLength(0);
    expect(dumpRes.dumpEdgeErrors.d1).toBeTruthy();
    expect(dumpRes.isContained).toBe(false);
  });

  it('clamps exterior points smoothly inside the polygon while leaving interior points untouched', () => {
    const poly = [
      { x: -50, y: -50 },
      { x: 50, y: -50 },
      { x: 50, y: 50 },
      { x: -50, y: 50 }
    ];

    expect(clampPointInsidePolygon(10, -12, poly)).toEqual({ x: 10, y: -12 });

    const clamped = clampPointInsidePolygon(90, 15, poly, 0.5);
    expect(pointInPolygon(clamped.x, clamped.y, poly)).toBe(true);
    expect(clamped.x).toBeCloseTo(49.5, 1);
    expect(clamped.y).toBeCloseTo(15, 1);
  });

  it('validates multiple disjoint and overlapping dump polygons inside the target', () => {
    const target = makeRect('t', -80, -80, 80, 80);
    const dumpA = makeRect('a', -50, -30, -10, 30);
    const dumpB = makeRect('b', 10, -30, 50, 30);
    const disjoint = validateDumpsInsideTarget(target, [dumpA, dumpB]);
    expect(disjoint.isContained).toBe(true);
    expect(disjoint.hasClosedDump).toBe(true);
    expect(disjoint.closedDumpPolygons).toHaveLength(2);

    const dumpOverlap = makeRect('c', -25, -20, 25, 20);
    const overlapping = validateDumpsInsideTarget(target, [dumpA, dumpOverlap]);
    expect(overlapping.isContained).toBe(true);
    expect(overlapping.closedDumpPolygons).toHaveLength(2);
  });

  it('ignores empty extra dump drafts when at least one valid closed dump exists', () => {
    const target = makeRect('t', -80, -80, 80, 80);
    const dumpA = makeRect('a', -30, -30, 30, 30);
    const emptyDump: PinOutlineDraft = { pins: [], edgesByPinId: {}, selectedPinId: null, selectedEdgePinId: null };
    const res = validateDumpsInsideTarget(target, [dumpA, emptyDump]);
    expect(res.isContained).toBe(true);
    expect(res.hasUnclosedNonEmptyDump).toBe(false);
    expect(res.closedDumpPolygons).toHaveLength(1);
  });

  it('rejects when an extra dump is unclosed or extends outside the target', () => {
    const target = makeRect('t', -60, -60, 60, 60);
    const dumpA = makeRect('a', -30, -20, -5, 20);
    const unclosedDump: PinOutlineDraft = {
      pins: [
        { id: 'u1', x: 10, y: -10 },
        { id: 'u2', x: 25, y: 10 }
      ],
      edgesByPinId: {},
      selectedPinId: null,
      selectedEdgePinId: null
    };
    const resUnclosed = validateDumpsInsideTarget(target, [dumpA, unclosedDump]);
    expect(resUnclosed.isContained).toBe(false);
    expect(resUnclosed.hasUnclosedNonEmptyDump).toBe(true);

    const outsideDump = makeRect('o', 20, -10, 75, 10);
    const resOutside = validateDumpsInsideTarget(target, [dumpA, outsideDump]);
    expect(resOutside.isContained).toBe(false);
    expect(resOutside.hasOutOfBoundsDump).toBe(true);
    expect(resOutside.dumpResults[1].outOfBoundsPinIds.has('o2')).toBe(true);
  });
});
