import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { filterPartOptionsByCamp } from '../../../data/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { describe as material } from './materialGeometry';
import { analyzeShape } from './shapeAnalysis';
import { contained, toWorld } from './compositor';
import { concaveLayout, gapCandidates, insertColourRepairs } from './whiteLayout';
import { cornersOf, localRegion } from './whiteRegions';
import { planes } from './thirdOptimize';
import type { FillRequest } from './types';

const fixture = JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteConcaveCleanupSeed.json', 'utf8'));
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const shape = analyzeShape(fixture.draft, 60)!;
describe('U-shaped white fill', () => {
  for (const camp of ['royal', 'third'] as const) {
    it(camp + ' seeds both arms without bridging the notch', () => {
      const parts = filterPartOptionsByCamp('deco', camp);
      const req: FillRequest = { draft: fixture.draft, atlas, parts, whiteCamp: camp, options: fixture.options };
      const m = material(parts.find(p => p.code === (camp === 'royal' ? 'royal_deco_47' : 'third_deco_45'))!, req, 0)!;
      const polygon = cornersOf(shape);
      expect(planes(shape)).toEqual([]);
      expect(polygon).toHaveLength(8);
      const stack = concaveLayout(shape, m);
      const mask = new Uint8Array(shape.grid.zone.length);
      const mid = Math.floor(stack.length / 2);
      const tip = toWorld(stack[mid], camp === 'third' ? { x: -5.5, y: 0 } : { x: 0, y: 7.5 });
      const g = shape.grid;
      mask[Math.floor((tip.y - g.y) / g.step) * g.width + Math.floor((tip.x - g.x) / g.step)] = 4;
      const repaired = insertColourRepairs(stack, shape, g, mask, 1);
      expect(repaired.length).toBe(stack.length + 1);
      expect(repaired[mid]).toBe(stack[mid]);
      expect(repaired[mid + 2]).toBe(stack[mid + 1]);
      expect(contained(repaired[mid + 1], shape)).toBe(true);
      const ordered = [0, 1, 2, 3].map(x => ({ ...stack[0], x: x + 0.1, y: 0.2, sx: 0.05, sy: 0.05, cos: 0, sin: 1 }));
      // Align both materials' white tips with the sample centres.
      for (const p of ordered) {
        if (camp === 'royal') p.x += 7.5 * p.sy;
        else p.y += 5.5 * p.sx;
      }
      const grid = { ...shape.grid, x: 0, y: 0, width: 4, height: 1, step: 1, zone: new Uint8Array([1, 1, 2, 1]) };
      const cells = new Uint8Array([2, 0, 0, 4]);
      expect(gapCandidates(ordered, grid, cells, 2)).toEqual([ordered[1], ordered[3]]);
      expect(gapCandidates(ordered, grid, cells, 1)).toEqual([ordered[3]]);
      expect(stack.length).toBeGreaterThan(999);
      expect(stack.length).toBeLessThanOrEqual(2048);
      expect(stack.some(p => p.y < 0 && p.x < -5)).toBe(true);
      expect(stack.some(p => p.y < 0 && p.x > 4)).toBe(true);
      expect(stack.every(p => contained(p, shape))).toBe(true);
      for (let i = 0; i < stack.length; i += 67) {
        const p = stack[i],
          region = localRegion(p, polygon);
        expect(region.length).toBe(polygon.length);
        for (const h of m.hull) {
          const v = toWorld(p, h);
          expect(region.every(([x, y, d]) => v.x * x + v.y * y <= d + 1e-6)).toBe(true);
        }
      }
    });
  }
});
