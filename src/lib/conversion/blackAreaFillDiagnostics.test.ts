import { describe, expect, it } from 'vitest';
import { EMPTY_BLACK_AREA_FILL_DRAFT, type BlackAreaFillDraft } from '../../types/blackAreaFill';
import { buildBlackAreaFillDiagnostics, buildDecorationRows, stringifyDiagnostics, summarizeGaps } from './blackAreaFillDiagnostics';

const empty = { selectedPinId: null, selectedEdgePinId: null };
const square = (s: number, edges = {}) => ({
  pins: [
    { id: 'a', x: -s, y: -s },
    { id: 'b', x: s, y: -s },
    { id: 'c', x: s, y: s },
    { id: 'd', x: -s, y: s }
  ],
  edgesByPinId: edges,
  ...empty
});

describe('blackAreaFillDiagnostics', () => {
  it('serializes pins, edges and containment', () => {
    const draft: BlackAreaFillDraft = {
      ...EMPTY_BLACK_AREA_FILL_DRAFT,
      target: square(10, {
        b: { mode: 'curve', controlX: 12, controlY: 0 },
        c: { mode: 'formula', formula: 'sin(t)' }
      }),
      dumps: [square(2), square(50)],
      dump: square(2),
      activeDumpIndex: 1
    };
    const d = buildBlackAreaFillDiagnostics({ draft, options: { blackThreshold: 4, whiteLimit: null } });
    expect(d.target.pins).toEqual([
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10]
    ]);
    expect(d.target.edges).toEqual([
      { at: 1, mode: 'curve', cx: 12, cy: 0 },
      { at: 2, mode: 'formula', formula: 'sin(t)' }
    ]);
    expect(d.dumps).toHaveLength(2);
    expect(d.options).toEqual({ blackThreshold: 4 });
    expect(d.problems?.some(p => p.startsWith('dump 1 pins outside target'))).toBe(true);
    expect(d.problems?.some(p => p.startsWith('dump 0'))).toBe(false);
    const text = JSON.stringify(d);
    expect(text).not.toContain('selectedPinId');
    expect(text).not.toContain('activeZone');
    expect(d.result).toBeNull();
    expect(d.gaps).toBeNull();
  });

  it('omits problems when valid and lists no edges for straight lines', () => {
    const draft: BlackAreaFillDraft = {
      ...EMPTY_BLACK_AREA_FILL_DRAFT,
      target: square(10),
      dumps: [square(2)],
      dump: square(2)
    };
    const d = buildBlackAreaFillDiagnostics({ draft, options: {} });
    expect('problems' in d).toBe(false);
    expect('edges' in d.target).toBe(false);
  });

  it('compacts decorations to code-only rows', () => {
    const mk = (i: number, extra = {}) => ({
      id: `id${i}`,
      code: `c${i}`,
      assetId: 'A',
      name: 'N',
      x: i,
      y: 2,
      scaleX: 1,
      scaleY: 1,
      rotation: 90,
      visible: true,
      opacity: 1,
      ...extra
    });
    const plain = buildDecorationRows([mk(0), mk(1, { scaleX: -0.1234 })]);
    expect(plain.rows[1][3]).toBe(-0.1234);
    expect(plain.rows[0]).toEqual(['c0', 0, 2, 1, 1, 90]);
    expect(JSON.stringify(plain)).not.toContain('assetId');
    expect('nonDefault' in plain).toBe(false);
    const odd = buildDecorationRows([mk(0), mk(1, { opacity: 0.5 })]);
    expect(odd.nonDefault).toEqual([{ i: 1, visible: true, opacity: 0.5 }]);
  });

  it('stringifyDiagnostics round-trips and keeps rows on one line', () => {
    const data = buildDecorationRows(
      Array.from({ length: 30 }, (_, i) => ({
        id: `${i}`,
        code: `c${i}`,
        assetId: 'A',
        name: 'N',
        x: i,
        y: i,
        scaleX: 1.5,
        scaleY: 1.5,
        rotation: 45,
        visible: true,
        opacity: 1
      }))
    );
    const text = stringifyDiagnostics({ decorations: data });
    expect(JSON.parse(text)).toEqual({ decorations: data });
    expect(text.split('\n').length).toBeLessThan(45);
  });

  it('merges gap cells into regions', () => {
    // 4x3 grid: two separate uncovered blobs
    const cells = new Uint8Array([1, 1, 0, 1, 1, 0, 0, 1, 2, 2, 0, 0]);
    const regions = summarizeGaps({ width: 4, height: 3, cells });
    expect(regions.uncovered).toHaveLength(2);
    expect(regions.uncovered[0]).toEqual({ bbox: [0, 0, 1, 1], cells: 3 });
    expect(regions.uncovered[1]).toEqual({ bbox: [3, 0, 3, 1], cells: 2 });
  });

  it('preserves excludedBoundary in result.verification', () => {
    const draft: BlackAreaFillDraft = {
      ...EMPTY_BLACK_AREA_FILL_DRAFT,
      target: square(10),
      dumps: [square(2)],
      dump: square(2)
    };
    const d = buildBlackAreaFillDiagnostics({
      draft,
      options: { blackThreshold: 4 },
      result: {
        decorations: [],
        originalLayerCount: 10,
        coveredRatio: 1,
        verification: { scale: 8, covered: 1000, total: 1000, excludedBoundary: 12 },
        leakRatio: 0,
        leakSamples: 0,
        backgroundLoss: 0,
        exposedSamples: 0,
        spillSamples: 0,
        largestLeakArea: 0
      }
    });
    expect(d.result?.verification).toEqual({ scale: 8, covered: 1000, total: 1000, excludedBoundary: 12 });
  });
});
