import { expect, it } from 'vitest';
import { distancePointToSegmentSquared } from '../pinOutlineGeometry';
import { outline } from '../../../test/blackFillFixtures';
import { analyzeShape } from './shapeAnalysis';
import { markUnreachableBoundary } from './reachability';
import type { BoundarySpec } from './reachability';
import type { Grid, Shape } from './types';

// Independent multi-source BFS: zone 0 has distance zero and virtual
// exterior cells are one step from the four outermost rows/columns.
function referenceRectangle(grid: Grid, shape: Shape, spec: BoundarySpec) {
  const { width, height, zone, step, x: gx, y: gy } = grid;
  const dist = new Int32Array(zone.length).fill(0x7fffffff);
  const queue: number[] = [];
  for (let i = 0; i < zone.length; i++)
    if (zone[i] === 0) {
      dist[i] = 0;
      queue.push(i);
    }
  for (let i = 0; i < zone.length; i++) {
    const x = i % width,
      y = Math.floor(i / width);
    if (zone[i] !== 0 && (x === 0 || y === 0 || x === width - 1 || y === height - 1)) {
      dist[i] = 1;
      queue.push(i);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head],
      x = i % width,
      y = Math.floor(i / width),
      next = dist[i] + 1;
    const neighbors = [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, y > 0 ? i - width : -1, y < height - 1 ? i + width : -1];
    for (const n of neighbors)
      if (n >= 0 && next < dist[n]) {
        dist[n] = next;
        queue.push(n);
      }
  }
  const radius = Math.ceil((spec.edgeDeadZone / step) * Math.SQRT2) + 1;
  let marked = 0;
  for (let i = 0; i < zone.length; i++) {
    if (zone[i] !== 1 || dist[i] > radius) continue;
    const wx = gx + ((i % width) + 0.5) * step,
      wy = gy + (Math.floor(i / width) + 0.5) * step;
    if (
      shape.polygon.some((p, j) => {
        const q = shape.polygon[(j + 1) % shape.polygon.length];
        return distancePointToSegmentSquared(wx, wy, p.x, p.y, q.x, q.y).distSq < spec.edgeDeadZone ** 2;
      })
    ) {
      zone[i] = 3;
      marked++;
    }
  }
  grid.total -= marked;
  return marked;
}

it.each([
  { name: 'isolated diagonal hole', width: 384, height: 320, minX: 24.5, minY: 24.5, margin: 0.2 },
  { name: 'virtual exterior cells', width: 384, height: 320, minX: 0.5, minY: 0.5, margin: 0.2 },
  { name: 'dense byte distance fallback', width: 80, height: 64, minX: 24.5, minY: 24.5, margin: 8 },
  { name: 'wide 16-bit distance fallback', width: 80, height: 64, minX: 24.5, minY: 24.5, margin: 180 }
])('matches independent Manhattan boundary marking for $name', ({ width, height, minX, minY, margin }) => {
  const shape = analyzeShape(
    {
      target: outline(
        [
          [minX, minY],
          [minX + 20, minY],
          [minX + 20, minY + 15],
          [minX, minY + 15]
        ],
        'target'
      ),
      dump: outline(
        [
          [minX + 8, minY + 5],
          [minX + 12, minY + 5],
          [minX + 12, minY + 9],
          [minX + 8, minY + 9]
        ],
        'dump'
      ),
      activeZone: 'target'
    },
    200
  );
  if (!shape) throw Error('Invalid rectangle fixture');
  const zone = new Uint8Array(width * height).fill(1);
  // This zero is diagonally adjacent to the rectangle's first cell.
  zone[(Math.floor(minY) + 1) * width + Math.floor(minX) + 1] = 0;
  zone[Math.floor(minY) * width + Math.floor(minX) + 3] = 2;
  zone[Math.floor(minY) * width + Math.floor(minX) + 4] = 3;
  const total = zone.reduce((n, z) => n + Number(z === 1), 0);
  const grid: Grid = { width, height, zone, step: 1, x: 0, y: 0, total };
  const expected = { ...grid, zone: grid.zone.slice() };
  const spec = { edgeDeadZone: margin, minCaliperWidth: 1, minScale: 0.05 };
  const count = referenceRectangle(expected, shape, spec);
  expect(count).toBeGreaterThan(0);
  expect(markUnreachableBoundary(grid, shape, spec)).toBe(count);
  expect(grid.total).toBe(expected.total);
  expect(Buffer.compare(grid.zone, expected.zone)).toBe(0);
  expect(grid.zone[Math.floor(minY) * width + Math.floor(minX) + 3]).toBe(2);
});
