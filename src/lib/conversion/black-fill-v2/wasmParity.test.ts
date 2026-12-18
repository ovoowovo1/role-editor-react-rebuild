import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { fillCases } from '../../../test/blackFillFixtures';
import { backdrop, backdropPixels } from './backdrop';
import { composite, place } from './compositor';
import { contourFit } from './contourFit';
import { optimizeLayout } from './layoutOptimizer';
import { materials } from './materialGeometry';
import { stamp } from './occlusionPlanner';
import { validator } from './qualityValidator';
import { analyzeShape } from './shapeAnalysis';
import type { FillRequest, Pose } from './types';
import { ensureBlackFillWasm, setBlackFillWasmEnabled } from './wasmKernel';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const tick = () => undefined;

function buildSampleStack(pool: Awaited<ReturnType<typeof materials>>, shape: NonNullable<ReturnType<typeof analyzeShape>>): Pose[] {
  const stack: Pose[] = [];
  const base = pool[0];
  const r = shape.radius;
  const s1 = Math.max(0.25, Math.min(2.5, (r * 1.4) / Math.max(6, Math.sqrt(base.area))));
  stack.push(place(base, shape.focus, s1, s1, 0.25, base.core));
  if (pool.length > 1) {
    const m2 = pool[1];
    const s2 = Math.max(0.2, Math.min(2.0, (r * 1.1) / Math.max(6, Math.sqrt(m2.area))));
    stack.push(place(m2, { x: shape.focus.x + r * 0.25, y: shape.focus.y - r * 0.15 }, s2, s2, -0.4, m2.core));
  }
  return stack;
}

describe('BlackFill WASM vs TS exact parity', () => {
  it('loads black_fill_wasm.wasm in Node/Vitest', async () => {
    setBlackFillWasmEnabled(true);
    const kernel = await ensureBlackFillWasm();
    expect(kernel).not.toBeNull();
  });

  it.each(['hat', 'ribbon', 'contrast'] as const)('matches TS pixel-for-pixel on %s', async (caseId) => {
    const kernel = (await ensureBlackFillWasm())!;
    expect(kernel).not.toBeNull();

    const baseContrastPart = parts.find((p) => p.code === 'skydow_deco_302');
    const underlay =
      caseId === 'contrast' && baseContrastPart
        ? [
            {
              id: 'base',
              assetId: baseContrastPart.id,
              code: baseContrastPart.code,
              name: 'base',
              x: 0,
              y: 0,
              scaleX: 1,
              scaleY: 1,
              rotation: 0,
              visible: true,
              opacity: 1
            }
          ]
        : [];
    const request: FillRequest = {
      draft: fillCases[caseId],
      parts,
      atlas,
      underlay,
      options: { blackThreshold: 32, targetCoverage: 0.99, preferredLayerCount: 40, maxLayerCount: 40, positionRange: 60 }
    };

    const shape = analyzeShape(request.draft, 60)!;
    shape.contrast = await backdrop(request, shape.grid, tick);
    shape.backdropRgba = await backdropPixels(request, shape.grid, tick);
    const pool = await materials(request, tick);
    const stack = buildSampleStack(pool, shape);

    // 1. composite() parity
    const tsPixels = composite(stack, shape.grid);
    const wasmPixels = new Uint8Array(tsPixels.length);
    kernel.composite(stack, shape.grid, wasmPixels);
    expect(wasmPixels).toEqual(tsPixels);

    // 2. validator() parity (run with existing V5.5 layout if present, or sample stack)
    let auditStack = stack;
    const v55Path = `reports/v55-strict40/v55-${caseId}-90.json`;
    if (fs.existsSync(v55Path)) {
      const saved = JSON.parse(fs.readFileSync(v55Path, 'utf-8'));
      const byCode = new Map(pool.map((m) => [m.part.code, m]));
      const restored: Pose[] = [];
      for (let i = saved.best.decorations.length - 1; i >= 0; i--) {
        const d = saved.best.decorations[i];
        const m = byCode.get(d.code);
        if (m) {
          const rad = (d.rotation * Math.PI) / 180;
          restored.push({ m, x: d.x, y: d.y, sx: d.scaleX, sy: d.scaleY, deg: d.rotation, cos: Math.cos(rad), sin: Math.sin(rad) });
        }
      }
      if (restored.length) auditStack = restored;
    }

    setBlackFillWasmEnabled(false);
    const validateTs = await validator(shape, request, tick);
    const tsVer = await validateTs(auditStack);

    setBlackFillWasmEnabled(true);
    const validateWasm = await validator(shape, request, tick);
    const wasmVer = await validateWasm(auditStack);

    expect(Boolean(wasmVer)).toBe(Boolean(tsVer));
    if (tsVer && wasmVer) {
      expect(wasmVer.result.coveredRatio).toBe(tsVer.result.coveredRatio);
      expect(wasmVer.result.leakSamples).toBe(tsVer.result.leakSamples);
      expect(wasmVer.result.spillSamples).toBe(tsVer.result.spillSamples);
      expect(wasmVer.result.largestLeakArea).toBe(tsVer.result.largestLeakArea);
      expect(wasmVer.result.visibleColorSamples).toBe(tsVer.result.visibleColorSamples);
      expect(wasmVer.result.exposedSamples).toBe(tsVer.result.exposedSamples);
      expect(wasmVer.result.backgroundLoss).toBeCloseTo(tsVer.result.backgroundLoss, 12);
      expect(wasmVer.mask).toEqual(tsVer.mask);
    }

    // 3. stamp() parity
    setBlackFillWasmEnabled(false);
    const tsStamp = stamp(auditStack[0], shape, 32);
    setBlackFillWasmEnabled(true);
    const wasmStamp = stamp(auditStack[0], shape, 32);
    expect(wasmStamp.area).toBe(tsStamp.area);
    expect(wasmStamp.inward).toBeCloseTo(tsStamp.inward, 12);
    expect(wasmStamp.words).toEqual(tsStamp.words);
    expect(wasmStamp.solid).toEqual(tsStamp.solid);
    expect(wasmStamp.tint).toEqual(tsStamp.tint);

    // 4. optimizeLayout() & contourFit() parity on small stack
    const optInput = auditStack.slice(0, Math.min(4, auditStack.length));
    setBlackFillWasmEnabled(false);
    const tsOpt = await optimizeLayout(optInput, shape, 32, tick, async () => undefined, 1, 65);
    const tsCon = await contourFit(optInput, shape, 32, tick, async () => undefined, 1, 16);

    setBlackFillWasmEnabled(true);
    const wasmOpt = await optimizeLayout(optInput, shape, 32, tick, async () => undefined, 1, 65);
    const wasmCon = await contourFit(optInput, shape, 32, tick, async () => undefined, 1, 16);

    expect(wasmOpt.map((p) => [p.x, p.y, p.sx, p.sy, p.deg])).toEqual(tsOpt.map((p) => [p.x, p.y, p.sx, p.sy, p.deg]));
    expect(wasmCon.map((p) => [p.x, p.y, p.sx, p.sy, p.deg])).toEqual(tsCon.map((p) => [p.x, p.y, p.sx, p.sy, p.deg]));
  });
});
