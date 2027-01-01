import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { filterPartOptionsByCamp } from '../../../data/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { outline } from '../../../test/blackFillFixtures';
import { analyzeShape } from './shapeAnalysis';
import { describe as describeMaterial } from './materialGeometry';
import { contained, footprint, place } from './compositor';
import { bandSearch, edgePlanner, findLongRims, finishRim, rimFinisher } from './edgeBands';
import { findPolygonArcs, planArcStrips } from './arcBands';
import { fringeCandidates, opaqueSeamRepairs, reinforce } from './fringeRepair';
import { screenFan, screenSparseWhiteFan, sparseWhiteFanProfile, whiteFan, whiteFanBudget } from './whiteFan';
import { restoreSeedStack } from './solver';
import { createVerifier, precisionGrid } from './precision';
import { ensureBlackFillWasm } from './wasmKernel';
import type { FillRequest } from './types';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'third');
const request: FillRequest = {
  draft: {
    target: outline([
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10]
    ]),
    dump: outline([
      [-2, -2],
      [2, -2],
      [0, 2]
    ]),
    activeZone: 'target'
  },
  atlas,
  parts,
  options: { positionRange: 60, preferredLayerCount: Infinity, targetCoverage: 1, blackThreshold: 4 }
};
const shape = analyzeShape(request.draft, 60)!;
const black = describeMaterial(parts.find(p => p.code === 'third_deco_40')!, request, 0)!;
const white = describeMaterial(parts.find(p => p.code === 'third_deco_45')!, request, 0)!;

it('keeps contour proposals within the remaining layer budget and outline', () => {
  const g = shape.grid;
  const cells = g.zone.slice();
  const plan = bandSearch(shape, [black], g, false, 4);
  const stack = [place(black, shape.focus, 0.05, 0.05, 0)];
  expect(plan(stack, cells, 0, 1)).toBeNull();
  for (let round = 0; round < 8; round++) {
    const next = plan(stack, cells, round, 4);
    if (next) {
      expect(next.length).toBeLessThanOrEqual(4);
      expect(next.every(p => contained(p, shape))).toBe(true);
    }
  }
  expect(finishRim(shape, [black], g, cells, 4, 2, 0).length).toBeLessThanOrEqual(2);
});

it('reinforces a translucent lip at its own depth and does not mutate the input', () => {
  const pose = place(black, { x: 0, y: 0 }, 0.1, 0.1, 0, { x: 0, y: 0 });
  const other = place(black, { x: 4, y: 4 }, 0.1, 0.1, 0);
  const stack = [pose, other];
  const grid = { x: -0.005, y: 0.395, width: 1, height: 1, step: 0.01, total: 1, zone: Uint8Array.of(1) };
  expect(fringeCandidates(stack, grid, Uint8Array.of(4), false, 4)).toEqual([0]);
  expect(reinforce(stack, [0, 1], 1)).toEqual([pose, pose, other]);
  expect(stack).toHaveLength(2);
});

it('keeps the fringe scan in row-major order and respects its 4096-hit cap', () => {
  const pose = place(black, { x: 0, y: 0 }, 0.1, 0.1, 0, { x: 0, y: 0 });
  const width = 4097;
  const grid = { x: -40965, y: -4.6, width, height: 1, step: 10, total: width, zone: new Uint8Array(width).fill(1) };
  const cells = new Uint8Array(width).fill(4);
  // Only the final sample intersects the known translucent lip at (0, 0.4).
  expect(fringeCandidates([pose], grid, cells, false, 4)).toEqual([]);
  cells[0] = 2;
  expect(fringeCandidates([pose], grid, cells, false, 4)).toEqual([0]);
});

it('keeps a capped white fan contained and removes exposed cyan strokes', () => {
  const fan = whiteFan(shape, white, 400, 16);
  expect(fan.length).toBeGreaterThan(0);
  expect(fan.length).toBeLessThanOrEqual(400);
  expect(fan.every(p => contained(p, shape))).toBe(true);
  const unsafe = place(white, { x: 6, y: 6 }, 0.2, 0.2, 0);
  expect(screenFan([unsafe], shape.grid, 9)).toEqual([]);
});

it('screens target pixels in ordinary footprint order and stops only the screening visit on rejection', () => {
  const pose = place(white, { x: 0, y: 0 }, 0.2, 0.2, 0);
  const grid = { ...shape.grid, zone: new Uint8Array(shape.grid.zone.length) };
  const ordinary: number[] = [];
  footprint(pose, grid, i => {
    ordinary.push(i);
    return false;
  });
  expect(ordinary.length).toBeGreaterThan(3);
  const target = ordinary.filter((_, i) => i % 2 === 0);
  for (const i of target) grid.zone[i] = 1;
  const opaque = new Float32Array(grid.zone.length);
  opaque[target[0]] = 1;
  const expected: number[] = [];
  footprint(
    pose,
    grid,
    i => {
      if (grid.zone[i] === 1) expected.push(i);
    },
    undefined,
    opaque
  );
  expect(expected).toEqual(target.slice(1));
  const screened: number[] = [];
  footprint(pose, grid, i => screened.push(i), undefined, opaque, true);
  expect(screened).toEqual(expected);
  const rejected: number[] = [];
  footprint(
    pose,
    grid,
    i => {
      rejected.push(i);
      return false;
    },
    undefined,
    opaque,
    true
  );
  expect(rejected).toEqual(expected.slice(0, 1));
});

it('supports white and black rimFinisher without duplicating existing poses', () => {
  const g = shape.grid;
  const cells = new Uint8Array(g.zone.length);
  // Mark a single near-edge cell uncovered.
  const idx = Math.floor(g.height / 2) * g.width + g.width - 3;
  for (let i = 0; i < g.zone.length; i++) if (g.zone[i] === 1) cells[i] = 2;
  cells[idx] = 1;

  const existing = [place(black, shape.focus, 0.05, 0.05, 0)];
  const finisher = rimFinisher(shape, [black], g, false, 4, 0);
  const next = finisher.next(existing, cells, 10);
  if (next) {
    expect(next.length).toBeGreaterThan(existing.length);
    const seen = new Set<string>();
    for (const p of next) {
      const key = `${p.m.part.code}|${p.x}|${p.y}|${p.sx}|${p.sy}|${p.deg}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
    // Simulate rejection -> binary split keeps queue pending when >1 added pose.
    const addedCount = next.length - existing.length;
    if (addedCount > 1) {
      expect(finisher.hasPending()).toBe(true);
    }
  }

  const whiteFinisher = rimFinisher(shape, [white], g, true, 16, 36);
  const whiteNext = whiteFinisher.next([place(white, shape.focus, 0.05, 0.05, 0)], cells, 10);
  if (whiteNext) {
    expect(whiteNext.every(p => contained(p, shape))).toBe(true);
  }
});

it('continues whiteFan across multi-pocket shapes', () => {
  const multiShape = {
    ...shape,
    foci: [
      { focus: { x: -3, y: 0 }, radius: 1.2 },
      { focus: { x: 3, y: 0 }, radius: 1.2 }
    ]
  };
  const fan = whiteFan(multiShape, white, 200, 16);
  expect(fan.length).toBeGreaterThan(0);
  expect(fan.length).toBeLessThanOrEqual(200);
  expect(fan.every(p => contained(p, multiShape))).toBe(true);
});

it('enforces minScale in whiteFan and produces valid opaqueSeamRepairs', () => {
  const filtered = whiteFan(shape, white, 200, 16, 0.05);
  expect(filtered.every(p => Math.min(Math.abs(p.sx), Math.abs(p.sy)) >= 0.05)).toBe(true);

  const g = shape.grid;
  const cells = new Uint8Array(g.zone.length).fill(2);
  const mid = Math.floor(g.height / 2) * g.width + Math.floor(g.width / 2);
  cells[mid] = 4;
  // Create a synthetic opaque off-color top layer.
  const rgba = new Uint8Array(16 * 16 * 4).fill(255);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 120;
    rgba[i + 1] = 10;
    rgba[i + 2] = 10;
  }
  const badMat = {
    ...black,
    width: 16,
    height: 16,
    originX: -8,
    originY: -8,
    rgba,
    hull: [
      { x: -9, y: -9 },
      { x: 9, y: -9 },
      { x: 9, y: 9 },
      { x: -9, y: 9 }
    ]
  };
  const culprit = place(badMat, { x: g.x + (Math.floor(g.width / 2) + 0.5) * g.step, y: g.y + (Math.floor(g.height / 2) + 0.5) * g.step }, 0.1, 0.1, 0);
  const fixEven = opaqueSeamRepairs([culprit], shape, [black], g, cells, false, 4, 2, 0, 0.05);
  expect(fixEven).not.toBeNull();
  const fixOdd = opaqueSeamRepairs([culprit], shape, [black], g, cells, false, 4, 2, 1, 0.05);
  expect(fixOdd).not.toBeNull();
  if (fixOdd) expect(fixOdd.every(p => contained(p, shape))).toBe(true);
});

it('plans longest-first rim strips without duplicating existing poses', () => {
  const g = shape.grid;
  const cells = new Uint8Array(g.zone.length);
  for (let y = 0; y < g.height; y++)
    for (let x = 0; x < g.width; x++) {
      const i = y * g.width + x;
      if (g.zone[i] !== 1) continue;
      const nearEdge = !g.zone[i - 1] || !g.zone[i + 1] || !g.zone[i - g.width] || !g.zone[i + g.width];
      cells[i] = nearEdge ? 1 : 2;
    }
  const plan = edgePlanner(shape, [black], g, false, 4, 0.05, 0);
  const first = plan(cells, 1, 32, []);
  expect(first.length).toBeGreaterThan(0);
  for (const p of first) {
    const longS = Math.max(Math.abs(p.sx), Math.abs(p.sy));
    const shortS = Math.min(Math.abs(p.sx), Math.abs(p.sy));
    expect(shortS).toBeGreaterThanOrEqual(0.05);
    expect(longS / shortS).toBeGreaterThanOrEqual(2);
  }
  const second = plan(cells, 1, 32, first);
  expect(second).toHaveLength(0);
});

it('keeps diagonal edge strips from being falsely suppressed by world AABB overlap', () => {
  const diamondDraft = {
    target: outline([
      [0, -10],
      [10, 0],
      [0, 10],
      [-10, 0]
    ]),
    dump: outline([
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2]
    ]),
    activeZone: 'target' as const
  };
  const dShape = analyzeShape(diamondDraft, 60)!;
  const g = dShape.grid;
  const cells = new Uint8Array(g.zone.length);
  for (let y = 0; y < g.height; y++)
    for (let x = 0; x < g.width; x++) {
      const i = y * g.width + x;
      if (g.zone[i] !== 1) continue;
      const nearEdge = !g.zone[i - 1] || !g.zone[i + 1] || !g.zone[i - g.width] || !g.zone[i + g.width];
      cells[i] = nearEdge ? 1 : 2;
    }
  const plan = edgePlanner(dShape, [black], g, false, 4, 0.05, 0);
  // Round 3 uses floorScale (0.05) -> multiple strips along each 14.1-unit diagonal edge.
  const strips = plan(cells, 3, 32, []);
  expect(strips.length).toBeGreaterThanOrEqual(4);
  // Re-running with the exact same strips must suppress duplicates.
  expect(plan(cells, 3, 32, strips)).toHaveLength(0);
});

it('selects long black rims (>50px) and places fewer strips on long straight edges', () => {
  const longBlack = describeMaterial(parts.find(p => p.code === 'third_deco_39')!, request, 0)!;
  const longRims = findLongRims([black, longBlack], false, 4);
  expect(longRims.length).toBeGreaterThan(0);
  expect(longRims[0].m.part.code).toBe('third_deco_39');
  expect(longRims[0].length).toBeGreaterThan(50);

  const g = shape.grid;
  const cells = new Uint8Array(g.zone.length);
  for (let y = 0; y < g.height; y++)
    for (let x = 0; x < g.width; x++) {
      const i = y * g.width + x;
      if (g.zone[i] !== 1) continue;
      const nearEdge = !g.zone[i - 1] || !g.zone[i + 1] || !g.zone[i - g.width] || !g.zone[i + g.width];
      cells[i] = nearEdge ? 1 : 2;
    }
  const planLong = edgePlanner(shape, [black, longBlack], g, false, 4, 0.05, 0);
  const picked = planLong(cells, 0, 32, []);
  expect(picked.some(p => p.m.part.code === 'third_deco_39')).toBe(true);
});

it('detects smooth polygon arcs and plans contained curved sprite strips without duplicates', () => {
  const curvedDraft = {
    target: outline([
      [0, -14],
      [6, -13],
      [11, -9],
      [14, -4],
      [14, 4],
      [11, 9],
      [6, 13],
      [0, 14],
      [-6, 13],
      [-11, 9],
      [-14, 4],
      [-14, -4],
      [-11, -9],
      [-6, -13]
    ]),
    dump: outline([
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2]
    ]),
    activeZone: 'target' as const
  };
  const arcShape = analyzeShape(curvedDraft, 60)!;
  const arcs = findPolygonArcs(arcShape);
  expect(arcs.length).toBeGreaterThanOrEqual(1);
  expect(arcs[0].edgeIndices.length).toBeGreaterThanOrEqual(3);

  const g = arcShape.grid;
  const cells = new Uint8Array(g.zone.length);
  for (let y = 0; y < g.height; y++)
    for (let x = 0; x < g.width; x++) {
      const i = y * g.width + x;
      if (g.zone[i] !== 1) continue;
      const nearEdge = !g.zone[i - 1] || !g.zone[i + 1] || !g.zone[i - g.width] || !g.zone[i + g.width];
      cells[i] = nearEdge ? 1 : 2;
    }
  const arcPool = [
    describeMaterial(parts.find(p => p.code === 'third_deco_27')!, request, 0)!,
    describeMaterial(parts.find(p => p.code === 'third_deco_38')!, request, 0)!,
    describeMaterial(parts.find(p => p.code === 'third_deco_46')!, request, 0)!,
    black
  ];
  const strips = planArcStrips(arcShape, arcPool, g, cells, false, 4, 0.05, 8, 0, []);
  for (const p of strips) {
    expect(contained(p, arcShape)).toBe(true);
    expect(Math.min(Math.abs(p.sx), Math.abs(p.sy))).toBeGreaterThanOrEqual(0.05);
  }
  if (strips.length) {
    expect(planArcStrips(arcShape, arcPool, g, cells, false, 4, 0.05, 8, 0, strips)).toHaveLength(0);
  }
});

for (const mode of ['black', 'white']) {
  it.runIf(process.env.FILL_REPLAY_DIR)(
    'replays ' + mode + ' diagnostics without a cached mask',
    async () => {
      const data = JSON.parse(readFileSync(process.env.FILL_REPLAY_DIR + '/' + mode + '-final.json', 'utf8'));
      const req: FillRequest = {
        ...request,
        whiteCamp: mode === 'white' ? 'third' : undefined,
        draft: { target: outline(data.target.pins), dump: outline(data.dumps[0].pins), activeZone: 'target' }
      };
      const stack = restoreSeedStack(
        data.decorations.rows.map(([code, x, y, scaleX, scaleY, rotation]: [string, number, number, number, number, number]) => ({
          code,
          x,
          y,
          scaleX,
          scaleY,
          rotation
        })),
        [],
        req
      );
      expect(stack).toHaveLength(data.result.layerCount);
      await ensureBlackFillWasm();
      const verified = await createVerifier(req, analyzeShape(req.draft, 60)!).check(stack);
      if (typeof verified === 'string') throw Error(verified);
      expect(verified.result.verification).toEqual(data.result.verification);
      expect(verified.result.spillSamples).toBe(0);
      expect(verified.result.leakSamples).toBe(0);
    },
    180000
  );
}

it('starts the third-camp fan inside a small triangular pocket at the editor scale floor', () => {
  const target = outline([
    [-4.05, -17.55],
    [-13.55, -12.15],
    [-16.25, -5.85],
    [-17.35, -0.45],
    [-17.35, 4.15],
    [-15.45, 9.35],
    [-12.15, 13.05],
    [-8.45, 16.05],
    [-3.55, 17.55],
    [5.55, 0.35]
  ]);
  const dump = outline(
    [
      [-8.05, -1.85],
      [-1.45, -2.25],
      [-5.15, 3.95]
    ],
    's'
  );
  const small = analyzeShape({ target, dump, activeZone: 'target' }, 60)!;
  const fan = whiteFan(small, white, 1500, 16, 0.05);
  expect(fan.length).toBe(1500);
  expect(fan.every(p => Math.min(p.sx, p.sy) >= 0.05)).toBe(true);
  expect(screenFan(fan, small.grid, 15).length).toBeGreaterThan(0);
});

it('keeps an unlimited white fan trial finite without capping explicit user budgets', () => {
  expect(whiteFanBudget(1000, 29, 0)).toBe(1000);
  expect(whiteFanBudget(300, 29, 7)).toBe(300);
  expect(whiteFanBudget(Infinity, 29, 0)).toBe(512);
  expect(whiteFanBudget(Infinity, 29, 4)).toBe(1024);
  expect(whiteFanBudget(Infinity, 1200, 0)).toBe(1328);
});

it('covers most of an angled Third white target with a sparse fan inside 400 layers', async () => {
  const draft = {
    target: outline([
      [0, -18],
      [15.6, -9],
      [15.6, 9],
      [0, 18],
      [-15.6, 9],
      [-15.6, -9]
    ]),
    dump: outline([
      [-3, -3],
      [3, -3],
      [3, 3],
      [-3, 3]
    ]),
    activeZone: 'target' as const
  };
  const req: FillRequest = {
    ...request,
    draft,
    whiteCamp: 'third',
    options: {
      ...request.options,
      blackThreshold: 16,
      maxLayerCount: 400,
      minDecoScale: 0.05,
      concentrateCyan: true,
      maxLeakRatio: 0.0002
    }
  };
  const angled = analyzeShape(draft, 60);
  const profile = sparseWhiteFanProfile(400, 0);
  if (!angled || !profile) throw new Error('Missing sparse fan fixture');
  expect(sparseWhiteFanProfile(399, 0)).toBeUndefined();
  expect(sparseWhiteFanProfile(499, 1)).toBeUndefined();
  expect(sparseWhiteFanProfile(500, 1)).toBeDefined();
  expect(sparseWhiteFanProfile(Infinity, 5)).toBeUndefined();
  const part = parts.find(p => p.code === 'third_deco_45');
  const material = part && describeMaterial(part, req, 0);
  if (!material) throw new Error('Missing Third white material');
  const raw = whiteFan(angled, material, profile.budget, 16, 0.05, profile);
  expect(raw.length).toBeLessThanOrEqual(400);
  expect(raw.every(p => contained(p, angled) && Math.min(p.sx, p.sy) >= 0.05)).toBe(true);
  await ensureBlackFillWasm();
  const screened = screenSparseWhiteFan(angled, material, profile.budget, 0.05, profile, precisionGrid(angled, 4), 16, 36, 20, true);
  expect(screened).toHaveLength(358);
  const checked = await createVerifier(req, angled, 128, [material]).check(screened);
  expect(typeof checked).not.toBe('string');
  if (typeof checked === 'string') return;
  expect(checked.stack.length).toBeLessThanOrEqual(400);
  expect(checked.result.coveredRatio).toBeGreaterThan(0.55);
  expect(checked.result.leakSamples).toBe(0);
  expect(checked.result.spillSamples).toBe(0);
}, 30000);

it('rescues a coarse-clean sparse Third white rectangle after fine screening collapses', async () => {
  const draft = {
    target: outline([
      [-16, -12],
      [16, -12],
      [16, 12],
      [-16, 12]
    ]),
    dump: outline([
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2]
    ]),
    activeZone: 'target' as const
  };
  const req: FillRequest = {
    ...request,
    draft,
    whiteCamp: 'third',
    options: {
      ...request.options,
      blackThreshold: 16,
      maxLayerCount: 400,
      minDecoScale: 0.05,
      concentrateCyan: true,
      maxLeakRatio: 0.0002
    }
  };
  const rectangle = analyzeShape(draft, 60);
  const profile = sparseWhiteFanProfile(400, 0);
  const part = parts.find(p => p.code === 'third_deco_45');
  const material = part && describeMaterial(part, req, 0);
  if (!rectangle || !profile || !material) throw new Error('Missing sparse rectangle fixture');
  await ensureBlackFillWasm();
  const fine = precisionGrid(rectangle, 4);
  const primary = screenSparseWhiteFan(rectangle, material, profile.budget, 0.05, profile, fine, 16, 36, 20, false);
  const rescued = screenSparseWhiteFan(rectangle, material, profile.budget, 0.05, profile, fine, 16, 36, 20, true);
  expect(primary.length).toBeLessThan(100);
  expect(rescued).toHaveLength(376);
  expect(rescued.every(p => contained(p, rectangle) && Math.min(Math.abs(p.sx), Math.abs(p.sy)) >= 0.05)).toBe(true);
  const checked = await createVerifier(req, rectangle, 128, [material]).check(rescued);
  expect(typeof checked).not.toBe('string');
  if (typeof checked === 'string') return;
  expect(checked.result.coveredRatio).toBeGreaterThan(0.39);
  expect(checked.result.leakSamples).toBe(0);
  expect(checked.result.spillSamples).toBe(0);
}, 60000);
