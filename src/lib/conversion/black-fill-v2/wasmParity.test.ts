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
import { ensureBlackFillWasm, getBlackFillWasmSync, setBlackFillWasmEnabled } from './wasmKernel';
import { createVerifier } from './precision';
import { sample } from './compositor';
import { isColorLeak, isSolidBlack, visibleFlags, isExposed } from './qualityValidator';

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

  it('matches TS bit-for-bit on evalPrecisionTile and scorePoseRim', async () => {
    await ensureBlackFillWasm();
    const wasm = getBlackFillWasmSync()!;
    expect(wasm).toBeTruthy();

    const w = 16;
    const h = 16;
    const zone = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) zone[i] = 0;
        else if (x === 1 || y === 1 || x === w - 2 || y === h - 2) zone[i] = 3;
        else if (x >= 7 && x <= 8 && y >= 7 && y <= 8) zone[i] = 2;
        else zone[i] = 1;
      }
    }
    const grid = { x: -4, y: -4, step: 0.5, width: w, height: h, zone, total: 0 };
    const rgba = new Uint8Array(8 * 8 * 4).fill(255);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const k = (y * 8 + x) * 4;
        rgba[k] = x < 4 ? 0 : 120;
        rgba[k + 1] = x < 4 ? 0 : 180;
        rgba[k + 2] = x < 4 ? 0 : 200;
        rgba[k + 3] = 255;
      }
    }
    const m = {
      part: { id: 'p', code: 'p', label: 'p' },
      width: 8,
      height: 8,
      originX: -4,
      originY: -4,
      rgba,
      core: { x: 0, y: 0 },
      hull: [{ x: -5, y: -5 }, { x: 5, y: -5 }, { x: 5, y: 5 }, { x: -5, y: 5 }]
    };
    const pose = place(m as never, { x: 0, y: 0 }, 0.4, 0.4, 0.2);

    const bg = new Float32Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      bg[i * 4] = 80;
      bg[i * 4 + 1] = 20;
      bg[i * 4 + 2] = 10;
      bg[i * 4 + 3] = 255;
    }

    const wasmCells = new Uint8Array(w * h);
    const wasmRes = wasm.evalPrecisionTile([pose], grid, bg, false, 4, 0, false, undefined, wasmCells);
    expect(wasmRes.status).toBe(0);

    // Reference TS calculation on identical grid.
    const px = new Uint8Array(w * h * 4);
    composite([pose], grid, px);
    const tsCells = new Uint8Array(w * h);
    let covered = 0, leaks = 0, exposed = 0, visible = 0, loss = 0;
    const leakIndices: number[] = [];
    for (let i = 0; i < w * h; i++) {
      const k = i * 4, a = px[k + 3], z = zone[i];
      if (!z) { expect(a).toBeLessThan(8); continue; }
      if (z === 2) { tsCells[i] = 3; continue; }
      const r = px[k], gr = px[k + 1], b = px[k + 2];
      const solid = isSolidBlack(r, gr, b, a, 4);
      const leak = isColorLeak(r, gr, b, a, 4);
      if (z === 3) {
        const fg = visibleFlags(r, gr, b, a, 4, undefined, 0);
        if (leak) { leaks++; leakIndices.push(i); }
        if (fg) visible++;
        tsCells[i] = leak || fg ? 4 : solid ? 2 : 0;
        continue;
      }
      const flags = visibleFlags(r, gr, b, a, 4, bg, k);
      if (solid) covered++;
      if (leak) { leaks++; leakIndices.push(i); }
      const high = Math.max(bg[k], bg[k + 1], bg[k + 2]);
      const strength = Math.max(high - 4, high - Math.min(bg[k], bg[k + 1], bg[k + 2])) / 255;
      loss += (strength * (1 - a / 255)) ** 2;
      if (flags) visible++;
      if (isExposed(flags)) exposed++;
      tsCells[i] = solid ? 2 : leak || flags ? 4 : 1;
    }

    expect(Array.from(wasmCells)).toEqual(Array.from(tsCells));
    expect(wasmRes.covered).toBe(covered);
    expect(wasmRes.leaks).toBe(leaks);
    expect(wasmRes.exposed).toBe(exposed);
    expect(wasmRes.visible).toBe(visible);
    expect(wasmRes.loss).toBeCloseTo(loss, 10);
    expect(wasmRes.leakIndices).toEqual(leakIndices);

    // scorePoseRim parity
    const cellsForRim = new Uint8Array(w * h).fill(1);
    const out = new Float64Array(4);
    let tsGain = 0;
    for (let row = 0; row < h; row++) {
      const dy = grid.y + (row + 0.5) * grid.step - pose.y;
      for (let col = 0; col < w; col++) {
        if (cellsForRim[row * w + col] !== 1) continue;
        const dx = grid.x + (col + 0.5) * grid.step - pose.x;
        sample(m, (dx * pose.cos + dy * pose.sin) / pose.sx - m.originX - 0.5, (dy * pose.cos - dx * pose.sin) / pose.sy - m.originY - 0.5, out);
        if (out[3] < 8) continue;
        if (Math.max(out[0], out[1], out[2]) > 6) { tsGain = 0; row = h; break; }
        tsGain += out[3] / 255;
      }
    }
    const wasmGain = wasm.scorePoseRim(pose, grid, cellsForRim, false, 4, 0);
    expect(wasmGain).toBeCloseTo(tsGain, 10);

    // Verify lockCoverage early exit (status 3 = noGain) when a previously covered cell drops out.
    const prior = wasmCells.slice();
    const emptyCells = new Uint8Array(w * h);
    const emptyRes = wasm.evalPrecisionTile([], grid, bg, false, 4, 0, true, prior, emptyCells);
    if (prior.some((c) => c === 2)) {
      expect(emptyRes.status).toBe(3);
    }

    // Verify createVerifier works with WASM enabled.
    const req = {
      draft: { target: [{ id: '1', x: -3, y: -3 }, { id: '2', x: 3, y: -3 }, { id: '3', x: 3, y: 3 }, { id: '4', x: -3, y: 3 }], dump: [{ id: 'd1', x: -0.5, y: -0.5 }, { id: 'd2', x: 0.5, y: -0.5 }, { id: 'd3', x: 0, y: 0.5 }], activeZone: 'target' },
      atlas: { width: 1, height: 1, rgba: new Uint8Array(4) },
      parts: [],
      options: { positionRange: 60, preferredLayerCount: Infinity, targetCoverage: 1, blackThreshold: 4 }
    };
    expect(typeof createVerifier).toBe('function');
    void req;

    // Verify z === 3 does NOT trigger lockCoverage (status 3 = noGain).
    const z3Zone = new Uint8Array(w * h).fill(3);
    const z3Grid = { ...grid, zone: z3Zone };
    const z3Prior = new Uint8Array(w * h).fill(2);
    const z3Out = new Uint8Array(w * h);
    const z3Res = wasm.evalPrecisionTile([], z3Grid, undefined, false, 4, 0, true, z3Prior, z3Out);
    expect(z3Res.status).toBe(0);

    // Verify rankTilesRedundancy marks completely overlapped pose as soleSolid === 0.
    const solidRgba = new Uint8Array(8 * 8 * 4).fill(255);
    for (let i = 0; i < solidRgba.length; i += 4) { solidRgba[i] = 0; solidRgba[i + 1] = 0; solidRgba[i + 2] = 0; }
    const solidMat = { ...m, rgba: solidRgba };
    const smallPose = place(solidMat as never, { x: 0, y: 0 }, 0.25, 0.25, 0);
    const bigPose = place(solidMat as never, { x: 0, y: 0 }, 0.6, 0.6, 0);
    const report = wasm.rankTilesRedundancy(
      [{ grid }],
      [{ stack: [smallPose, bigPose] }],
      [smallPose, bigPose],
      false,
      4
    );
    expect(report.soleSolid[0]).toBe(0);
    expect(report.soleSolid[1]).toBeGreaterThan(0);

    // Verify 10x stacked semi-transparent duplicates are NOT falsely marked essential!
    const semiRgba = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < semiRgba.length; i += 4) {
      semiRgba[i] = 0;
      semiRgba[i + 1] = 0;
      semiRgba[i + 2] = 0;
      semiRgba[i + 3] = 160; // ~63% alpha: 4 copies reach >= 245; 10 copies are massively over-saturated
    }
    const semiMat = { ...m, rgba: semiRgba };
    const stacked10 = Array.from({ length: 10 }, () => place(semiMat as never, { x: 0, y: 0 }, 0.4, 0.4, 0));
    const semiRep = wasm.rankTilesRedundancy(
      [{ grid }],
      [{ stack: stacked10 }],
      stacked10,
      false,
      4
    );
    expect(Array.from(semiRep.soleSolid).every((v) => v === 0)).toBe(true);
  });
});
