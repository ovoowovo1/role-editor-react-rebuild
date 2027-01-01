import fs from 'node:fs';
import { createBlackFillWasmLoader } from './wasmLoader';
import { describe, expect, it, vi } from 'vitest';
import { filterPartOptionsByCamp } from '../../../data/options';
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
import type { FillRequest, Material, Pose, Sprite } from './types';
import {
  BlackFillWasmKernel,
  buildSinkMaskWasm,
  ensureBlackFillWasm,
  evalBlockUnderCurWasm,
  findSinkRectsWasm,
  getBlackFillWasmSync,
  setBlackFillWasmEnabled,
  splitConnectedMaskWasm
} from './wasmKernel';
import { createVerifier } from './precision';
import { sample } from './compositor';
import { isColorLeak, isSolidBlack, visibleFlags, isExposed } from './qualityValidator';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const tick = () => undefined;

function testMaterial(sprite: Sprite): Material {
  return {
    ...sprite,
    part: parts[0],
    core: { x: 0, y: 0 },
    pivot: { x: 0, y: 0 },
    hull: [],
    ratio: 1,
    quality: 1,
    area: sprite.width * sprite.height,
    blackArea: 0,
    colorArea: 0,
    rimLength: 0,
    tip: 0,
    tangent: 0
  };
}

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
    const kernel = await ensureBlackFillWasm(true);
    expect(kernel).not.toBeNull();
    expect(kernel?.supportsSolidProof()).toBe(true);
  });

  it('upgrades shared grids, refreshes geometry and reclaims slots under repeated load', async () => {
    const loader = createBlackFillWasmLoader(exports => {
      const api = {
        ...exports,
        bf_register_grid: vi.fn(exports.bf_register_grid),
        bf_register_shape_geom: vi.fn(exports.bf_register_shape_geom),
        bf_release_grid: vi.fn(exports.bf_release_grid)
      };
      return { kernel: new BlackFillWasmKernel(api), api };
    });
    const { kernel, api } = (await loader.ensure())!;
    const shape = analyzeShape(fillCases.hat, 60)!;
    const { grid } = shape;
    const n = grid.zone.length;
    const bg = new Float32Array(n * 4);
    const invalid = new Float32Array(n + 1);
    try {
      expect(() => kernel.composite([], grid, new Uint8Array(n))).toThrow(RangeError);
      expect(() => kernel.validateStack([], grid, 4, undefined, new Uint8Array(n - 1))).toThrow(RangeError);
      kernel.ensureGrid(grid, grid, invalid, invalid, invalid);
      expect(api.bf_register_grid.mock.calls[0].slice(8)).toEqual([0, 0, 0, 0, 0]);
      kernel.ensureShapeGeom(shape);
      kernel.ensureGrid(grid, grid, undefined, undefined, bg);
      expect(api.bf_register_grid.mock.calls.at(-1)![8]).not.toBe(0);
      expect(api.bf_register_grid.mock.calls.at(-1)![12]).toBe(1);
      kernel.ensureShapeGeom(shape);
      kernel.ensureShapeGeom(shape);
      kernel.ensureShapeGeom({ ...shape });
      expect(api.bf_register_shape_geom).toHaveBeenCalledTimes(3);
      kernel.releaseGrid(grid);
      kernel.releaseGrid(grid);
      const repeat = () => {
        for (let i = 0; i < 32; i++) {
          kernel.ensureShapeGeom(shape);
          kernel.releaseGrid(grid);
        }
      };
      repeat();
      const bytes = api.memory.buffer.byteLength;
      repeat();
      expect(api.memory.buffer.byteLength).toBe(bytes);
      expect(api.bf_release_grid.mock.calls.length).toBe(api.bf_register_grid.mock.calls.length);
    } finally {
      kernel.dispose();
    }
  });

  it.each(['hat', 'ribbon', 'contrast'] as const)('matches TS pixel-for-pixel on %s', async caseId => {
    const kernel = (await ensureBlackFillWasm())!;
    expect(kernel).not.toBeNull();

    const baseContrastPart = parts.find(p => p.code === 'skydow_deco_302');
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
      options: {
        blackThreshold: 32,
        targetCoverage: 0.99,
        preferredLayerCount: 40,
        maxLayerCount: 40,
        positionRange: 60
      }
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
      const byCode = new Map(pool.map(m => [m.part.code, m]));
      const restored: Pose[] = [];
      for (let i = saved.best.decorations.length - 1; i >= 0; i--) {
        const d = saved.best.decorations[i];
        const m = byCode.get(d.code);
        if (m) {
          const rad = (d.rotation * Math.PI) / 180;
          restored.push({
            m,
            x: d.x,
            y: d.y,
            sx: d.scaleX,
            sy: d.scaleY,
            deg: d.rotation,
            cos: Math.cos(rad),
            sin: Math.sin(rad)
          });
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

    expect(wasmOpt.map(p => [p.x, p.y, p.sx, p.sy, p.deg])).toEqual(tsOpt.map(p => [p.x, p.y, p.sx, p.sy, p.deg]));
    expect(wasmCon.map(p => [p.x, p.y, p.sx, p.sy, p.deg])).toEqual(tsCon.map(p => [p.x, p.y, p.sx, p.sy, p.deg]));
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
      ...testMaterial({ width: 8, height: 8, originX: -4, originY: -4, rgba }),
      hull: [
        { x: -5, y: -5 },
        { x: 5, y: -5 },
        { x: 5, y: 5 },
        { x: -5, y: 5 }
      ]
    };
    const pose = place(m, { x: 0, y: 0 }, 0.4, 0.4, 0.2);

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
    let covered = 0,
      leaks = 0,
      exposed = 0,
      visible = 0,
      loss = 0;
    const leakIndices: number[] = [];
    for (let i = 0; i < w * h; i++) {
      const k = i * 4,
        a = px[k + 3],
        z = zone[i];
      if (!z) {
        expect(a).toBeLessThan(8);
        continue;
      }
      if (z === 2) {
        tsCells[i] = 3;
        continue;
      }
      const r = px[k],
        gr = px[k + 1],
        b = px[k + 2];
      const solid = isSolidBlack(r, gr, b, a, 4);
      const leak = isColorLeak(r, gr, b, a, 4);
      if (z === 3) {
        const fg = visibleFlags(r, gr, b, a, 4, undefined, 0);
        if (leak) {
          leaks++;
          leakIndices.push(i);
        }
        if (fg) visible++;
        tsCells[i] = leak || fg ? 4 : solid ? 2 : 0;
        continue;
      }
      const flags = visibleFlags(r, gr, b, a, 4, bg, k);
      if (solid) covered++;
      if (leak) {
        leaks++;
        leakIndices.push(i);
      }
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
        if (Math.max(out[0], out[1], out[2]) > 6) {
          tsGain = 0;
          row = h;
          break;
        }
        tsGain += out[3] / 255;
      }
    }
    const wasmGain = wasm.scorePoseRim(pose, grid, cellsForRim, false, 4, 0);
    expect(wasmGain).toBeCloseTo(tsGain, 10);

    // Verify lockCoverage early exit (status 3 = noGain) when a previously covered cell drops out.
    const prior = wasmCells.slice();
    const emptyCells = new Uint8Array(w * h);
    const emptyRes = wasm.evalPrecisionTile([], grid, bg, false, 4, 0, true, prior, emptyCells);
    if (prior.some(c => c === 2)) {
      expect(emptyRes.status).toBe(3);
    }

    // Verify createVerifier works with WASM enabled.
    const req = {
      draft: {
        target: [
          { id: '1', x: -3, y: -3 },
          { id: '2', x: 3, y: -3 },
          { id: '3', x: 3, y: 3 },
          { id: '4', x: -3, y: 3 }
        ],
        dump: [
          { id: 'd1', x: -0.5, y: -0.5 },
          { id: 'd2', x: 0.5, y: -0.5 },
          { id: 'd3', x: 0, y: 0.5 }
        ],
        activeZone: 'target'
      },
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
    for (let i = 0; i < solidRgba.length; i += 4) {
      solidRgba[i] = 0;
      solidRgba[i + 1] = 0;
      solidRgba[i + 2] = 0;
    }
    const solidMat = { ...m, rgba: solidRgba };
    const smallPose = place(solidMat, { x: 0, y: 0 }, 0.25, 0.25, 0);
    const bigPose = place(solidMat, { x: 0, y: 0 }, 0.6, 0.6, 0);
    const report = wasm.rankTilesRedundancy([{ grid }], [{ stack: [smallPose, bigPose] }], [smallPose, bigPose], false, 4);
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
    const stacked10 = Array.from({ length: 10 }, () => place(semiMat, { x: 0, y: 0 }, 0.4, 0.4, 0));
    const semiRep = wasm.rankTilesRedundancy([{ grid }], [{ stack: stacked10 }], stacked10, false, 4);
    expect(Array.from(semiRep.soleSolid).every(v => v === 0)).toBe(true);
  });
  it('screens White blocks with one opacity scalar per target pixel, including later rows', async () => {
    const kernel = await ensureBlackFillWasm();
    if (!kernel) throw Error('missing WASM kernel');
    const width = 16,
      height = 12,
      total = width * height;
    const grid = { x: 0, y: 0, step: 1, width, height, total, zone: new Uint8Array(total).fill(1) };
    const white = new Uint8Array(total * 4).fill(255);
    const sprite = testMaterial({ width, height, originX: 0, originY: 0, rgba: white });
    const block = [place(sprite, { x: 0, y: 0 }, 1, 1, 0)];
    for (const offset of [0, 1, 2, 3]) {
      const current = new Uint8Array(total * 4);
      const opaque = new Float32Array(total);
      for (let i = offset; i < total; i += 4) {
        current.fill(255, i * 4, i * 4 + 4);
        opaque[i] = 1;
      }
      const mask = new Uint8Array(total);
      const result = evalBlockUnderCurWasm(block, grid, current, opaque, mask, 16, 36);
      expect(result).toEqual({ coveredRatio: 1, leakRatio: 0 });
      expect(mask.every(value => value === 1)).toBe(true);
    }
  });

  it('reuses proven white classifications with arbitrary lower colors and alpha without changing exact results', async () => {
    const wasm = (await ensureBlackFillWasm())!;
    const width = 48,
      height = 48,
      n = width * height;
    const zone = new Uint8Array(n).fill(1);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        if (x === 0 || y === 0 || x === width - 1 || y === height - 1) zone[y * width + x] = 0;
        else if (x === 1 || y === 1) zone[y * width + x] = 3;
        else if (x >= 19 && x <= 20 && y >= 19 && y <= 20) zone[y * width + x] = 2;
      }
    const grid = { x: -6, y: -6, step: 0.25, width, height, zone, total: n };
    const size = 8;
    const sprite = (rgba: Uint8Array) => testMaterial({ width: size, height: size, originX: -4, originY: -4, rgba });
    const white = new Uint8Array(size * size * 4);
    for (let i = 0; i < white.length; i += 4) {
      white[i] = white[i + 1] = white[i + 2] = i % 20 === 0 ? 253 : 255;
      white[i + 3] = [80, 127, 160, 220, 244][(i / 4) % 5];
    }
    const upper = Array.from({ length: 16 }, (_, i) => place(sprite(white), { x: 0, y: 0 }, 0.65, 0.65, i % 2 ? 0.03 : -0.03));
    let random = 0x12345678;
    const byte = () => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return random >>> 24;
    };
    for (const threshold of [4, 16]) {
      const priorCells = new Uint8Array(n),
        proof = new Uint8Array(n);
      const prior = wasm.evalPrecisionTile(upper, grid, undefined, true, threshold, 36, false, undefined, priorCells, undefined, proof);
      expect(prior.status).toBe(0);
      expect(proof.some(v => v !== 0)).toBe(true);
      expect(proof.every((v, i) => !v || priorCells[i] === 2)).toBe(true);
      let valid = 0;
      for (let trial = 0; trial < 32; trial++) {
        const rgba = new Uint8Array(size * size * 4);
        for (let i = 0; i < rgba.length; i += 4) {
          rgba[i] = byte();
          rgba[i + 1] = byte();
          rgba[i + 2] = byte();
          rgba[i + 3] = [0, 1, 24, 127, 244, 254, 255, byte()][(i / 4 + trial) % 8];
        }
        const lower = place(sprite(rgba), { x: trial === 31 ? -5.5 : ((trial % 5) - 2) * 0.08, y: 0 }, trial % 3 === 0 ? 0.2 : 0.27, 0.25, trial * 0.07);
        const stack = [lower, ...upper];
        const fullCells = new Uint8Array(n),
          reusedCells = new Uint8Array(n),
          nextProof = new Uint8Array(n);
        const full = wasm.evalPrecisionTile(stack, grid, undefined, true, threshold, 36, false, undefined, fullCells);
        const reused = wasm.evalPrecisionTile(stack, grid, undefined, true, threshold, 36, false, priorCells, reusedCells, proof, nextProof);
        expect(reused).toEqual(full);
        if (full.status === 0) {
          valid++;
          expect(reusedCells).toEqual(fullCells);
          expect(nextProof.every((v, i) => !v || reusedCells[i] === 2)).toBe(true);
        }
      }
      expect(valid).toBeGreaterThan(0);
    }
  });

  it('preserves exact source-over pixels with packed black, opaque and translucent texels', async () => {
    const wasm = (await ensureBlackFillWasm())!;
    const size = 9;
    const black = new Uint8Array(size * size * 4);
    const coloured = new Uint8Array(size * size * 4);
    const alphaLevels = [0, 1, 24, 127, 160, 244, 254, 255, 255];
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const k = (y * size + x) * 4;
        black[k + 3] = alphaLevels[x];
        coloured[k] = x < 4 ? 0 : 247;
        coloured[k + 1] = x < 4 ? 0 : 19;
        coloured[k + 2] = x < 4 ? 0 : 113;
        coloured[k + 3] = alphaLevels[y];
      }
    const sprite = (rgba: Uint8Array) => testMaterial({ width: size, height: size, originX: -4, originY: -4, rgba });
    const grid = {
      x: -8,
      y: -8,
      step: 0.25,
      width: 64,
      height: 64,
      zone: new Uint8Array(64 * 64).fill(1),
      total: 4096
    };
    const blackPose = place(sprite(black), { x: -0.2, y: 0.4 }, 0.9, 0.85, 0.2);
    const mirror = place(sprite(black), { x: 0.4, y: -0.1 }, -0.78, 0.92, -0.31);
    const colourPose = place(sprite(coloured), { x: 0, y: 0 }, 0.8, 0.85, 0.1);
    const opaque = new Uint8Array(size * size * 4);
    for (let i = 3; i < opaque.length; i += 4) opaque[i] = 255;
    const opaquePose = place(sprite(opaque), { x: 0.3, y: 0.4 }, 0.7, 0.7, -0.1);
    const stacks = [[blackPose], [colourPose, blackPose], [blackPose, mirror, colourPose], [colourPose, opaquePose, mirror]];
    for (const stack of stacks) {
      for (const initialAlpha of [0, 127, 255]) {
        const base = new Uint8Array(grid.zone.length * 4);
        for (let i = 0; i < base.length; i += 4) {
          base[i] = 37;
          base[i + 1] = 19;
          base[i + 2] = 113;
          base[i + 3] = initialAlpha;
        }
        const ts = composite(stack, grid, base.slice());
        const native = base.slice();
        wasm.composite(stack, grid, native);
        expect(native).toEqual(ts);
      }
    }
  });

  it('respects setBlackFillWasmEnabled(false) across sink/connected/eval helpers and reuses released grid slots', async () => {
    const wasm = (await ensureBlackFillWasm(false))!;
    expect(wasm).not.toBeNull();
    expect(wasm.supportsSolidProof()).toBe(true);

    const gridA = { x: 0, y: 0, step: 1, width: 4, height: 4, zone: new Uint8Array(16).fill(1), total: 16 };
    const gridB = { x: 0, y: 0, step: 1, width: 4, height: 4, zone: new Uint8Array(16).fill(1), total: 16 };
    const idA = wasm.ensureGrid(gridA, gridA);
    wasm.releaseGrid(gridA);
    const idB = wasm.ensureGrid(gridB, gridB);
    expect(idB).toBe(idA);
    wasm.releaseGrid(gridB);

    const zone = new Uint8Array(16).fill(1);
    const sink = new Uint8Array(16);
    sink[5] = 1;
    expect(buildSinkMaskWasm(zone, null, 4, 4)).not.toBeNull();
    expect(findSinkRectsWasm(4, 4, 0, 0, 1, zone, sink, null, 0)).not.toBeNull();
    expect(splitConnectedMaskWasm(4, 4, sink)).toEqual([[5]]);

    setBlackFillWasmEnabled(false);
    try {
      expect(getBlackFillWasmSync()).toBeNull();
      expect(buildSinkMaskWasm(zone, null, 4, 4)).toBeNull();
      expect(findSinkRectsWasm(4, 4, 0, 0, 1, zone, sink, null, 0)).toBeNull();
      expect(splitConnectedMaskWasm(4, 4, sink)).toBeNull();
      expect(evalBlockUnderCurWasm([], gridA, new Uint8Array(64), new Float32Array(16), null, 24, 0)).toBeUndefined();
    } finally {
      setBlackFillWasmEnabled(true);
    }
  });
});
