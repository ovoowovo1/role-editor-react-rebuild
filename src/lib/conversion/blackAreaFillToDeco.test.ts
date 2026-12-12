import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../../mock/options';
import type { BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { PinOutlineDraft } from '../../types/pinOutline';
import {
  rasterizeOptionToRgba,
  type DecodedAtlasRgba
} from './blackAreaFillMaterials';
import {
  compareBlackAreaFillCandidates,
  generateBlackAreaFillDecos
} from './blackAreaFillToDeco';
import { pointInPolygon, samplePinOutlineBoundary } from './pinOutlineGeometry';
import type { DecorationLayer, PartOption } from '../../types/role';

function decodePngFile(filePath: string): DecodedAtlasRgba {
  const buf = fs.readFileSync(filePath);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(offset + 8);
      height = buf.readUInt32BE(offset + 12);
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const v = raw[rowStart + x];
      const a = x >= 4 ? rgba[dstStart + x - 4] : 0;
      const b = y > 0 ? rgba[dstStart - stride + x] : 0;
      const c = x >= 4 && y > 0 ? rgba[dstStart - stride + x - 4] : 0;
      const pred = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth(a, b, c) : 0;
      rgba[dstStart + x] = (v + pred) & 255;
    }
  }

  return { width, height, rgba };
}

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

/**
 * Independent WebGL-equivalent bilinear-filtered compositor audit:
 * composites every output decoration bottom-to-top using 2x2 bilinear sampling
 * on native frame-1 RGBA rasters and verifies 0 visible pixels outside the exact
 * continuous blue polygon and 0 colored chroma leaks inside the black target area.
 */
function auditBilinearWebglComposite(
  decorations: readonly DecorationLayer[],
  options: readonly PartOption[],
  atlas: DecodedAtlasRgba,
  draft: BlackAreaFillDraft,
  blackThreshold: number
): { outsideVisiblePixels: number; insideColorLeakPixels: number } {
  const targetPoly = samplePinOutlineBoundary(draft.target, 0.5).polygon;
  const dumpPoly = samplePinOutlineBoundary(draft.dump, 0.5).polygon;
  const optById = new Map(options.map((o) => [o.id, o]));
  const rasters = new Map<string, ReturnType<typeof rasterizeOptionToRgba>>();

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of targetPoly) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const step = 0.75;
  const pad = 10;
  const originX = minX - pad;
  const originY = minY - pad;
  const width = Math.ceil((maxX - minX + pad * 2) / step);
  const height = Math.ceil((maxY - minY + pad * 2) / step);
  const out = new Uint8Array(width * height * 4);

  // Bottom-to-top painter order (`decorations[length - 1]` -> `decorations[0]`)
  for (let i = decorations.length - 1; i >= 0; i -= 1) {
    const deco = decorations[i];
    const opt = optById.get(deco.assetId);
    if (!opt) continue;
    let raster = rasters.get(opt.id);
    if (raster === undefined) {
      raster = rasterizeOptionToRgba(opt, atlas);
      rasters.set(opt.id, raster);
    }
    if (!raster) continue;

    const rad = (deco.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const a = cos * deco.scaleX;
    const b = sin * deco.scaleX;
    const c = -sin * deco.scaleY;
    const d = cos * deco.scaleY;
    const det = a * d - b * c;
    if (Math.abs(det) <= 1e-12) continue;
    const invDet = 1 / det;

    const lx0 = raster.originX - 1;
    const ly0 = raster.originY - 1;
    const lx1 = raster.originX + raster.width + 1;
    const ly1 = raster.originY + raster.height + 1;
    const xs = [
      a * lx0 + c * ly0 + deco.x,
      a * lx1 + c * ly0 + deco.x,
      a * lx0 + c * ly1 + deco.x,
      a * lx1 + c * ly1 + deco.x
    ];
    const ys = [
      b * lx0 + d * ly0 + deco.y,
      b * lx1 + d * ly0 + deco.y,
      b * lx0 + d * ly1 + deco.y,
      b * lx1 + d * ly1 + deco.y
    ];

    const gx0 = Math.max(0, Math.floor((Math.min(...xs) - originX) / step));
    const gx1 = Math.min(width - 1, Math.ceil((Math.max(...xs) - originX) / step));
    const gy0 = Math.max(0, Math.floor((Math.min(...ys) - originY) / step));
    const gy1 = Math.min(height - 1, Math.ceil((Math.max(...ys) - originY) / step));

    const rw = raster.width;
    const rh = raster.height;
    const rgba = raster.rgba;

    const sampleChannel = (px: number, py: number, ch: number): number => {
      if (px < 0 || px >= rw || py < 0 || py >= rh) return 0;
      return rgba[(py * rw + px) * 4 + ch];
    };

    for (let gy = gy0; gy <= gy1; gy += 1) {
      const wy = originY + (gy + 0.5) * step;
      const dy = wy - deco.y;
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const wx = originX + (gx + 0.5) * step;
        const dx = wx - deco.x;
        const lx = (d * dx - c * dy) * invDet - raster.originX - 0.5;
        const ly = (-b * dx + a * dy) * invDet - raster.originY - 0.5;
        if (lx < -1 || lx >= rw || ly < -1 || ly >= rh) continue;

        const x0 = Math.floor(lx);
        const y0 = Math.floor(ly);
        const fx = lx - x0;
        const fy = ly - y0;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const srcA =
          (sampleChannel(x0, y0, 3) * w00 +
            sampleChannel(x0 + 1, y0, 3) * w10 +
            sampleChannel(x0, y0 + 1, 3) * w01 +
            sampleChannel(x0 + 1, y0 + 1, 3) * w11) / 255;
        if (srcA <= 0.004) continue;

        const srcR =
          sampleChannel(x0, y0, 0) * w00 +
          sampleChannel(x0 + 1, y0, 0) * w10 +
          sampleChannel(x0, y0 + 1, 0) * w01 +
          sampleChannel(x0 + 1, y0 + 1, 0) * w11;
        const srcG =
          sampleChannel(x0, y0, 1) * w00 +
          sampleChannel(x0 + 1, y0, 1) * w10 +
          sampleChannel(x0, y0 + 1, 1) * w01 +
          sampleChannel(x0 + 1, y0 + 1, 1) * w11;
        const srcB =
          sampleChannel(x0, y0, 2) * w00 +
          sampleChannel(x0 + 1, y0, 2) * w10 +
          sampleChannel(x0, y0 + 1, 2) * w01 +
          sampleChannel(x0 + 1, y0 + 1, 2) * w11;

        const dstIdx = (gy * width + gx) * 4;
        const dstA = out[dstIdx + 3] / 255;
        const outA = srcA + dstA * (1 - srcA);
        if (outA <= 0) continue;
        const invOutA = 1 / outA;
        out[dstIdx] = Math.round((srcR * srcA + out[dstIdx] * dstA * (1 - srcA)) * invOutA);
        out[dstIdx + 1] = Math.round((srcG * srcA + out[dstIdx + 1] * dstA * (1 - srcA)) * invOutA);
        out[dstIdx + 2] = Math.round((srcB * srcA + out[dstIdx + 2] * dstA * (1 - srcA)) * invOutA);
        out[dstIdx + 3] = Math.round(outA * 255);
      }
    }
  }

  let outsideVisiblePixels = 0;
  let insideColorLeakPixels = 0;
  for (let gy = 0; gy < height; gy += 1) {
    const wy = originY + (gy + 0.5) * step;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = (gy * width + gx) * 4;
      const a = out[idx + 3];
      if (a < 8) continue;
      const wx = originX + (gx + 0.5) * step;
      if (!pointInPolygon(wx, wy, targetPoly)) {
        outsideVisiblePixels += 1;
      } else if (!pointInPolygon(wx, wy, dumpPoly) && a >= 100) {
        const r = out[idx];
        const g = out[idx + 1];
        const b = out[idx + 2];
        const maxRgb = Math.max(r, g, b);
        const minRgb = Math.min(r, g, b);
        if (maxRgb > blackThreshold + 16 || maxRgb - minRgb > 18) {
          insideColorLeakPixels += 1;
        }
      }
    }
  }

  return { outsideVisiblePixels, insideColorLeakPixels };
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
