import { contained, toWorld } from './compositor';
import type { Pose, Shape } from './types';

type Point = { x: number; y: number };

// Discard only redundant straight-line samples, keeping reflex vertices.
export function cornersOf(shape: Shape) {
  const points = shape.polygon;
  return points.filter((p, i) => {
    const a = points[(i + points.length - 1) % points.length],
      b = points[(i + 1) % points.length];
    return Math.abs((p.x - a.x) * (b.y - p.y) - (p.y - a.y) * (b.x - p.x)) > 1e-10;
  });
}

// Separate each boundary segment from the convex stamp, using the segment
// normal or a supporting hull edge. The closest barriers define a local
// convex region even when a single global half-plane intersection is empty.
export function localRegion(p: Pose, polygon: Point[]) {
  const h = p.m.hull.map(v => toWorld(p, v));
  const result: number[][] = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i],
      b = polygon[(i + 1) % polygon.length];
    let best = -Infinity,
      edge: number[] = [];
    function axis(u: Point, v: Point) {
      let x = v.y - u.y,
        y = u.x - v.x;
      const len = Math.hypot(x, y);
      if (!len) return;
      x /= len;
      y /= len;
      if (x * (a.x + b.x - 2 * p.x) + y * (a.y + b.y - 2 * p.y) < 0) {
        x = -x;
        y = -y;
      }
      const d = Math.min(x * a.x + y * a.y, x * b.x + y * b.y);
      let max = -Infinity;
      for (const q of h) max = Math.max(max, q.x * x + q.y * y);
      if (d - max > best) {
        best = d - max;
        edge = [x, y, d];
      }
    }
    axis(a, b);
    if (best < 0) for (let j = 0; j < h.length; j++) axis(h[j], h[(j + 1) % h.length]);
    if (best >= -1e-6) result.push(edge);
  }
  return result;
}

// Editor rounding of position, scale or angle can move a hull across an edge.
export function snapInside(p: Pose, shape: Shape, edges: number[][]) {
  for (let i = 0; i < 8 && !contained(p, shape); i++) {
    let err = -Infinity,
      dx = 0,
      dy = 0;
    for (const [u, v, b] of edges)
      for (const h of p.m.hull) {
        const d = p.x * u + p.y * v - b + h.x * p.sx * (p.cos * u + p.sin * v) + h.y * p.sy * (p.cos * v - p.sin * u);
        if (d > err) {
          err = d;
          dx = u;
          dy = v;
        }
      }
    if (err < -0.01) break;
    p.x = Math.round(1000 * (p.x - dx * (err + 0.002))) / 1000;
    p.y = Math.round(1000 * (p.y - dy * (err + 0.002))) / 1000;
  }
  return contained(p, shape);
}
