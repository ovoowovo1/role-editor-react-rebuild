import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../../mock/options';
import { DEFAULT_BLACK_AREA_FILL_OPTIONS, type BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { PinOutlineDraft } from '../../types/pinOutline';
import type { DecorationLayer } from '../../types/role';
import { auditBilinearWebglComposite, decodePngFile } from '../../test/blackFillAudit';
import { compareBlackAreaFillCandidates, generateBlackAreaFillDecos } from './blackAreaFillToDeco';

function makeRectDraft(prefix: string, x0: number, y0: number, x1: number, y1: number): PinOutlineDraft {
  return {
    pins: [
      { id: `${prefix}-1`, x: x0, y: y0 },
      { id: `${prefix}-2`, x: x1, y: y0 },
      { id: `${prefix}-3`, x: x1, y: y1 },
      { id: `${prefix}-4`, x: x0, y: y1 }
    ],
    edgesByPinId: {},
    selectedPinId: null,
    selectedEdgePinId: null
  };
}

/** Reproduces the user's screenshot geometry: large irregular blue polygon (~180x160) with a smaller inner orange dump pocket on the left. */
function makeScreenshotLikeDraft(): BlackAreaFillDraft {
  const target: PinOutlineDraft = {
    pins: [
      { id: 't-1', x: -85, y: -25 },
      { id: 't-2', x: -55, y: -70 },
      { id: 't-3', x: 55, y: -85 },
      { id: 't-4', x: 92, y: -15 },
      { id: 't-5', x: 75, y: 65 },
      { id: 't-6', x: 5, y: 80 },
      { id: 't-7', x: -82, y: 55 }
    ],
    edgesByPinId: {},
    selectedPinId: null,
    selectedEdgePinId: null
  };
  const dump: PinOutlineDraft = {
    pins: [
      { id: 'd-1', x: -62, y: -22 },
      { id: 'd-2', x: -24, y: -18 },
      { id: 'd-3', x: -20, y: 18 },
      { id: 'd-4', x: -46, y: 26 },
      { id: 'd-5', x: -66, y: 8 }
    ],
    edgesByPinId: {},
    selectedPinId: null,
    selectedEdgePinId: null
  };
  return { target, dump, activeZone: 'dump' };
}

const realAtlas = decodePngFile(path.resolve(process.cwd(), 'public/assets/gaf/decorations.png'));

describe('blackAreaFillToDeco (two-phase unlimited cover + reduction with WebGL bilinear proof)', () => {
  for (const camp of ['skydow', 'royal', 'third'] as const) {
    it(`${camp}: covers large blue polygon around inner orange dump, reduces in Phase 2, and keeps 0 bilinear spill/leak`, async () => {
      const campOptions = filterPartOptionsByCamp('deco', camp);
      const draft = makeScreenshotLikeDraft();
      const phasesSeen = new Set<string>();
      let previewFrames = 0;

      const result = await generateBlackAreaFillDecos(draft, campOptions, realAtlas, {
        blackThreshold: 32,
        targetCoverage: 0.82,
        positionRange: 60,
        asyncYield: false,
        maxOptimizeRounds: 1,
        maxOptimizeMs: 1200,
        onProgress: (p) => {
          phasesSeen.add(p.phase);
          if (p.preview && p.preview.width > 0 && p.preview.height > 0) {
            previewFrames += 1;
          }
        }
      });

      const campIds = new Set(campOptions.map((o) => o.id));
      expect(result.cancelled).toBe(false);
      expect(result.decorations.length).toBeGreaterThan(0);
      expect(result.phase1LayerCount).toBeGreaterThanOrEqual(result.decorations.length);
      expect(result.outsideSpillPixels).toBe(0);
      expect(result.nonBlackLeakPixels).toBe(0);
      expect(result.coveredRatio).toBeGreaterThanOrEqual(0.8);
      expect(result.preview).not.toBeNull();
      expect(phasesSeen.has('cover')).toBe(true);
      expect(previewFrames).toBeGreaterThan(0);
      for (const deco of result.decorations) {
        expect(campIds.has(deco.assetId)).toBe(true);
      }

      const bilinearAudit = auditBilinearWebglComposite(
        result.decorations,
        campOptions,
        realAtlas,
        draft,
        32
      );
      expect(bilinearAudit.outsideVisiblePixels).toBe(0);
      expect(bilinearAudit.insideColorLeakPixels).toBe(0);
    }, 90_000);
  }

  it('fills a curved blue polygon with an inner dump pocket with 0 bilinear spill/leak and supports stopAndApply', async () => {
    const campOptions = filterPartOptionsByCamp('deco', 'royal');
    const target: PinOutlineDraft = {
      pins: [
        { id: 't1', x: -45, y: -32 },
        { id: 't2', x: 45, y: -32 },
        { id: 't3', x: 45, y: 32 },
        { id: 't4', x: -45, y: 32 }
      ],
      edgesByPinId: {
        t4: { mode: 'curve', controlX: -62, controlY: 0 }
      },
      selectedPinId: null,
      selectedEdgePinId: null
    };
    const draft: BlackAreaFillDraft = {
      target,
      dump: makeRectDraft('d', -15, -14, 15, 14),
      activeZone: 'target'
    };

    let stopRequested = false;
    const result = await generateBlackAreaFillDecos(draft, campOptions, realAtlas, {
      blackThreshold: 32,
      targetCoverage: 0.8,
      positionRange: 60,
      asyncYield: false,
      shouldStopAndApply: () => stopRequested,
      onProgress: (p) => {
        if (p.phase === 'optimize-search' && p.trials >= 1) {
          stopRequested = true;
        }
      },
      maxOptimizeRounds: 1,
      maxOptimizeMs: 1200
    });

    expect(result.cancelled).toBe(false);
    expect(result.decorations.length).toBeGreaterThan(0);
    expect(result.decorations.length).toBeLessThanOrEqual(result.phase1LayerCount);
    expect(result.outsideSpillPixels).toBe(0);
    expect(result.nonBlackLeakPixels).toBe(0);
    expect(result.coveredRatio).toBeGreaterThanOrEqual(0.75);

    const bilinearAudit = auditBilinearWebglComposite(
      result.decorations,
      campOptions,
      realAtlas,
      draft,
      32
    );
    expect(bilinearAudit.outsideVisiblePixels).toBe(0);
    expect(bilinearAudit.insideColorLeakPixels).toBe(0);
  }, 90_000);

  it('compareBlackAreaFillCandidates prioritizes reaching target (and exact 100%) before minimizing layer count', () => {
    // At targetCoverage = 1.0, exact 100% always beats 99.9% even with more layers.
    expect(
      compareBlackAreaFillCandidates(
        { coveredRatio: 1.0, bestLayerCount: 80 },
        { coveredRatio: 0.999, bestLayerCount: 20 },
        1.0
      )
    ).toBeLessThan(0);

    // When both reach 100%, fewer layers wins.
    expect(
      compareBlackAreaFillCandidates(
        { coveredRatio: 1.0, bestLayerCount: 24 },
        { coveredRatio: 1.0, bestLayerCount: 40 },
        1.0
      )
    ).toBeLessThan(0);

    // At 95% target, within 0.2% coverage difference, fewer layers wins.
    expect(
      compareBlackAreaFillCandidates(
        { coveredRatio: 0.910, bestLayerCount: 18 },
        { coveredRatio: 0.911, bestLayerCount: 35 },
        0.95
      )
    ).toBeLessThan(0);
  });

  for (const strategy of ['edge-flush', 'outside-in'] as const) {
    it(`${strategy}: pushes a sharp-corner polygon to >= 98% coverage with 0 WebGL bilinear spill/leak`, async () => {
      const campOptions = filterPartOptionsByCamp('deco', 'third');
      const draft: BlackAreaFillDraft = {
        target: {
          pins: [
            { id: 't1', x: -55, y: -15 },
            { id: 't2', x: -10, y: -50 },
            { id: 't3', x: 60, y: -58 },
            { id: 't4', x: 20, y: 55 },
            { id: 't5', x: -35, y: 40 }
          ],
          edgesByPinId: {},
          selectedPinId: null,
          selectedEdgePinId: null
        },
        dump: makeRectDraft('d', -22, -16, 8, 12),
        activeZone: 'target'
      };

      const result = await generateBlackAreaFillDecos(draft, campOptions, realAtlas, {
        strategy,
        blackThreshold: 32,
        targetCoverage: 0.99,
        positionRange: 80,
        asyncYield: false,
        maxOptimizeRounds: 1,
        maxOptimizeMs: 1200
      });

      expect(result.cancelled).toBe(false);
      expect(result.strategy).toBe(strategy);
      expect(result.decorations.length).toBeGreaterThan(0);
      expect(result.outsideSpillPixels).toBe(0);
      expect(result.nonBlackLeakPixels).toBe(0);
      expect(result.coveredRatio).toBeGreaterThanOrEqual(0.98);

      const bilinearAudit = auditBilinearWebglComposite(
        result.decorations,
        campOptions,
        realAtlas,
        draft,
        32
      );
      expect(bilinearAudit.outsideVisiblePixels).toBe(0);
      expect(bilinearAudit.insideColorLeakPixels).toBe(0);
    }, 120_000);
  }

  for (const strategy of ['block-tiling', 'wavefront-lns'] as const) {
    it(`${strategy}: produces 0 WebGL bilinear spill/leak on rectangular target`, async () => {
      const campOptions = filterPartOptionsByCamp('deco', 'royal');
      const draft: BlackAreaFillDraft = {
        target: makeRectDraft('t', -45, -32, 45, 32),
        dump: makeRectDraft('d', -15, -14, 15, 14),
        activeZone: 'target'
      };

      const result = await generateBlackAreaFillDecos(draft, campOptions, realAtlas, {
        strategy,
        blackThreshold: 32,
        targetCoverage: 0.92,
        positionRange: 60,
        asyncYield: false,
        maxOptimizeRounds: 1,
        maxOptimizeMs: 1200
      });

      expect(result.cancelled).toBe(false);
      expect(result.strategy).toBe(strategy);
      expect(result.decorations.length).toBeGreaterThan(0);
      expect(result.outsideSpillPixels).toBe(0);
      expect(result.nonBlackLeakPixels).toBe(0);
      expect(result.coveredRatio).toBeGreaterThanOrEqual(0.9);

      const bilinearAudit = auditBilinearWebglComposite(
        result.decorations,
        campOptions,
        realAtlas,
        draft,
        32
      );
      expect(bilinearAudit.outsideVisiblePixels).toBe(0);
      expect(bilinearAudit.insideColorLeakPixels).toBe(0);
    }, 90_000);
  }

  for (const strategy of ['edge-flush', 'wavefront-lns'] as const) {
    it(`${strategy}: bootstraps out of a narrow wall-hugging orange triangle (third camp, threshold 16) to >= 92% with 0 WebGL bilinear spill/leak`, async () => {
      const campOptions = filterPartOptionsByCamp('deco', 'third');
      const draft: BlackAreaFillDraft = {
        target: {
          pins: [
            { id: 't1', x: 0, y: -24 },
            { id: 't2', x: 6.5, y: 0 },
            { id: 't3', x: 0, y: 24 },
            { id: 't4', x: -14, y: 18 },
            { id: 't5', x: -20, y: 0 },
            { id: 't6', x: -14, y: -18 }
          ],
          edgesByPinId: {},
          selectedPinId: null,
          selectedEdgePinId: null
        },
        dump: {
          pins: [
            { id: 'd1', x: 0, y: -20 },
            { id: 'd2', x: 6, y: 0 },
            { id: 'd3', x: 0, y: 20 }
          ],
          edgesByPinId: {},
          selectedPinId: null,
          selectedEdgePinId: null
        },
        activeZone: 'dump'
      };

      const result = await generateBlackAreaFillDecos(draft, campOptions, realAtlas, {
        strategy,
        blackThreshold: 16,
        targetCoverage: 0.99,
        positionRange: 80,
        asyncYield: false,
        maxOptimizeRounds: 1,
        maxOptimizeMs: 1000
      });

      expect(result.cancelled).toBe(false);
      expect(result.decorations.length).toBeGreaterThan(0);
      expect(result.outsideSpillPixels).toBe(0);
      expect(result.nonBlackLeakPixels).toBe(0);
      expect(result.coveredRatio).toBeGreaterThanOrEqual(0.92);

      const bilinearAudit = auditBilinearWebglComposite(
        result.decorations,
        campOptions,
        realAtlas,
        draft,
        16
      );
      expect(bilinearAudit.outsideVisiblePixels).toBe(0);
      expect(bilinearAudit.insideColorLeakPixels).toBe(0);
    }, strategy === 'wavefront-lns' ? 150_000 : 90_000);
  }

  it('rejects and warns when dump polygon extends outside target polygon', async () => {
    const campOptions = filterPartOptionsByCamp('deco', 'skydow');
    const draft: BlackAreaFillDraft = {
      target: makeRectDraft('t', -30, -30, 30, 30),
      dump: makeRectDraft('d', 10, -15, 50, 15),
      activeZone: 'dump'
    };

    const result = await generateBlackAreaFillDecos(draft, campOptions, realAtlas, {
      blackThreshold: 32,
      targetCoverage: 0.99,
      positionRange: 80,
      asyncYield: false
    });

    expect(result.decorations).toHaveLength(0);
    expect(result.outsideSpillPixels).toBe(0);
    expect(result.nonBlackLeakPixels).toBe(0);
    expect(result.warnings.some((w) => w.key === 'extra.blackAreaFill.warning.dumpOutsideTarget')).toBe(true);
  });
});

function contour(points: number[][]): PinOutlineDraft {
  return {
    ...makeRectDraft('t', 0, 0, 1, 1),
    pins: points.map(([x, y], i) => ({ id: 't' + i, x, y }))
  };
}

// Synthetic outlines: the reference files contain decorations, not the original pins.
const characterCases: Array<[string, PinOutlineDraft, PinOutlineDraft]> = [
  ['hat', contour([[-20, 9], [-16, -1], [-8, -10], [2, -13], [13, -12], [20, -8],
    [10, -6], [7, 0], [6, 10], [-6, 7]]), makeRectDraft('d', -13, 0, 3, 5)],
  ['headdress', contour([[-16, -4], [-10, -12], [0, -9], [10, -12], [16, -4],
    [13, 10], [0, 7], [-13, 10]]), makeRectDraft('d', -9, -6, 9, 4)],
  ['circle', contour(Array.from({ length: 32 }, (_, i) => [
    14 * Math.cos(i * Math.PI / 16), 14 * Math.sin(i * Math.PI / 16)
  ])), makeRectDraft('d', -6, -6, 6, 6)],
  ['strip', makeRectDraft('t', -20, -5, 20, 5), makeRectDraft('d', -13, -2, 13, 2)]
];

describe('character-scale black rims', () => {
  it.each(characterCases)('%s: covers visible gaps with legal, rounded layers', async (name, target, dump) => {
    const options = filterPartOptionsByCamp('deco', 'skydow');
    const draft: BlackAreaFillDraft = { target, dump, activeZone: 'target' };
    let atBudget: DecorationLayer[] = [];
    const result = await generateBlackAreaFillDecos(draft, options, realAtlas, {
      ...DEFAULT_BLACK_AREA_FILL_OPTIONS, strategy: 'block-tiling', asyncYield: false,
      maxOptimizeRounds: 0, maxOptimizeMs: 0,
      onProgress: p => {
        if (p.layerCount === 40 && p.decorations) atBudget = p.decorations;
      }
    });
    const audit = auditBilinearWebglComposite(result.decorations, options, realAtlas, draft, 32, 0.125);
    expect(audit.outsideVisiblePixels).toBe(0);
    expect(audit.insideColorLeakPixels).toBe(0);
    expect(audit.coverage).toBeGreaterThanOrEqual(result.coveredRatio - 0.02);
    expect(result.visibleGaps).toBe(0);
    expect(result.coveredRatio).toBeGreaterThanOrEqual(0.94);
    if (name === 'hat') {
      // Baseline: 31.75% at 40 layers; 317 layers at 92.09% (same 0.125-unit audit).
      expect(auditBilinearWebglComposite(atBudget, options, realAtlas, draft, 32, 0.125).coverage).toBeGreaterThan(0.75);
      expect(audit.coverage).toBeGreaterThan(0.92);
      expect(result.decorations.length).toBeLessThanOrEqual(158);
    }
  }, 90_000);

  it('ranks visible gaps before layer count once both candidates meet the target', () => {
    const clean = { coveredRatio: 0.99, bestLayerCount: 38, visibleGaps: 0 };
    const hole = { coveredRatio: 0.994, bestLayerCount: 25, visibleGaps: 1 };
    expect(compareBlackAreaFillCandidates(clean, hole, 0.99)).toBeLessThan(0);
    expect(compareBlackAreaFillCandidates(clean, hole, 1)).toBeGreaterThan(0);
  });
});

describe('black fill control and gap semantics', () => {
  it('separates a visible interior seam from a one-cell outer fringe', async () => {
    const { buildFillGrid } = await import('./black-area-fill/gridAndGeometry');
    const { visibleGaps } = await import('./black-area-fill/visibleGaps');
    const grid = buildFillGrid(makeRectDraft('t', -5, -5, 5, 5).pins, makeRectDraft('d', -1, -1, 1, 1).pins)!;
    const covered = grid.maskTarget.slice();
    for (let i = 0; i < covered.length; i++) if (grid.distToOutside[i] <= grid.step) covered[i] = 0;
    expect(visibleGaps(grid, covered)).toHaveLength(0);
    const before = covered.slice();
    for (let x = 8; x < 18; x++) covered[10 * grid.width + x] = 0;
    expect(visibleGaps(grid, covered, before)).toMatchObject([{ interior: true, angle: 0 }]);
    expect(visibleGaps(grid, covered, covered)).toHaveLength(0);
  });

  it('does not treat the preferred layer count as a hard cap and cancels without applying', async () => {
    const [, target, dump] = characterCases[0];
    const abort = new AbortController();
    const result = await generateBlackAreaFillDecos({ target, dump, activeZone: 'target' },
      filterPartOptionsByCamp('deco', 'skydow'), realAtlas, {
        ...DEFAULT_BLACK_AREA_FILL_OPTIONS, signal: abort.signal, preferredLayerCount: 1,
        asyncYield: false, maxOptimizeRounds: 0, maxOptimizeMs: 0,
        onProgress: p => { if (p.layerCount >= 2) abort.abort(); }
      });
    expect(result.cancelled).toBe(true);
    expect(result.decorations).toEqual([]);
  });
});
