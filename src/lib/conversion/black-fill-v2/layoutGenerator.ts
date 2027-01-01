import type { Vec2 } from '../pinOutlineGeometry';
import { contained, place, toWorld } from './compositor';
import { materialRoles } from './materialGeometry';
import { cell, nearestFocus } from './shapeAnalysis';
import type { Checkpoint, Material, Pose, Shape } from './types';

export function randomSource(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

// Fit complete silhouettes at many positions independently of the orange pocket.
// This approximate size search is followed by a continuous perimeter check.
function fit(shape: Shape, m: Material, at: Vec2, angle: number, aspect: number, pivot = m.core) {
  const cos = Math.cos(angle),
    sin = Math.sin(angle),
    g = shape.grid;
  const ax = Math.sqrt(Math.abs(aspect)) * Math.sign(aspect),
    ay = 1 / Math.abs(ax);
  const offsets = m.hull.map(q => ({
    x: (q.x - pivot.x) * ax * cos - (q.y - pivot.y) * ay * sin,
    y: (q.x - pivot.x) * ax * sin + (q.y - pivot.y) * ay * cos
  }));
  let low = 0,
    high = Math.min(5 / Math.max(Math.abs(ax), ay), (2 * shape.extent) / Math.sqrt(m.area));
  for (let k = 0; k < 9; k++) {
    const s = (low + high) / 2;
    const fits = offsets.every(o => {
      const x = Math.floor((at.x + o.x * s - g.x) / g.step),
        y = Math.floor((at.y + o.y * s - g.y) / g.step);
      return x >= 0 && x < g.width && g.zone[x + g.width * y];
    });
    if (fits) low = s;
    else high = s;
  }
  for (const f of [1, 0.985, 0.95, 0.89, 0.78, 0.6]) {
    const p = place(m, at, ax * low * f, ay * low * f, angle, pivot);
    if (contained(p, shape)) return p;
  }
  return null;
}

/** Base of a closing sequence. It can be almost as large as the target even
 * if the pocket itself is less than a single search pixel wide. */
export function closingBases(shape: Shape, m: Material, offset: number): Pose[] {
  const poses: Pose[] = [];
  const foci = shape.foci && shape.foci.length > 0 ? shape.foci : [{ focus: shape.focus, radius: shape.radius }];
  for (const item of foci) {
    for (let k = 0; k < 24; k++)
      for (const ratio of [0.4, 0.65, 1, 1.5, 2.4]) {
        const pose = fit(shape, m, item.focus, offset + (k * Math.PI) / 12, ratio, m.pivot);
        if (pose) poses.push(pose);
      }
  }
  return poses.sort((a, b) => b.sx * b.sy - a.sx * a.sy);
}

export async function layoutDictionary(shape: Shape, materials: Material[], pass: number, tick: Checkpoint) {
  const g = shape.grid,
    random = randomSource(301 + pass * 827);
  const interior: number[] = [];
  for (let i = 0; i < g.zone.length; i++) if (g.zone[i] && shape.distance[i] > g.step * 1.5) interior.push(i);
  const poses: Pose[] = [];
  const seen = new Set<string>();
  function offer(p: Pose | null) {
    if (!p || Math.abs(p.sx * p.sy) * p.m.area < g.step * g.step * 8) return;
    const key = [
      p.m.part.code,
      Math.round(p.x / g.step),
      Math.round(p.y / g.step),
      Math.round(p.deg / 10),
      Math.sign(p.sx),
      Math.round(Math.abs(p.sx / p.sy) * 5)
    ].join('/');
    if (!seen.has(key)) {
      seen.add(key);
      poses.push(p);
    }
  }
  // Sample inward normals on straight runs; point the protruding black tip
  // toward convex vertices. A second family follows rays through the interior.
  for (const edge of shape.outline) {
    const normal = edge.angle + Math.PI / 2 - edge.bend / 2;
    const targetFocus = nearestFocus(edge.point, shape);
    const theta = Math.atan2(targetFocus.y - edge.point.y, targetFocus.x - edge.point.x);
    const length = Math.hypot(targetFocus.x - edge.point.x, targetFocus.y - edge.point.y);
    for (let k = 0; k < 24; k++) {
      const m = materials[k % 3 === 0 ? 0 : Math.floor(random() ** 2 * materials.length)];
      const dir = k % 2 ? normal : theta;
      const radius = k % 2 ? shape.extent * (0.025 + random() * 0.24) : length * (0.24 + random() * 0.68);
      const at = { x: edge.point.x + radius * Math.cos(dir), y: edge.point.y + radius * Math.sin(dir) };
      const angle = k % 3 === 0 ? edge.angle - m.tangent : k % 3 === 1 ? dir + Math.PI - m.tip : random() * Math.PI * 2;
      const aspect = 0.22 * 21 ** random();
      offer(fit(shape, m, at, angle, aspect));
    }
    const pause = tick('layout', 24);
    if (pause) await pause;
  }
  for (let i = 0; i < 1350 && interior.length; i++) {
    const at = cell(g, interior[Math.floor(random() * interior.length)]);
    const m = materials[Math.floor(random() ** 2 * materials.length)];
    offer(fit(shape, m, at, random() * 2 * Math.PI, (random() < 0.5 ? -1 : 1) * Math.exp((random() - 0.5) * 3.12)));
    const pause = tick('layout', 1);
    if (pause) await pause;
  }
  return poses;
}

export function transformed(p: Pose, dx: number, dy: number, rotation: number, mult: number) {
  const center = toWorld(p, p.m.core);
  return place(p.m, { x: center.x + dx, y: center.y + dy }, p.sx * mult, p.sy * mult, (p.deg * Math.PI) / 180 + rotation);
}

// Resample a spread of existing anchors with materials suited to local clearance.
export function specializedPoses(shape: Shape, pool: Material[], poses: Pose[]) {
  const { wide, narrow, seal } = materialRoles(pool);
  const result: Pose[] = [];
  const g = shape.grid;
  for (let i = 0; i < poses.length; i += 5) {
    const p = poses[i],
      center = toWorld(p, p.m.core);
    const index = Math.floor((center.x - g.x) / g.step) + g.width * Math.floor((center.y - g.y) / g.step);
    const aspect = p.sx / p.sy;
    const choices = shape.distance[index] < shape.extent * 0.1 || Math.abs(Math.log(Math.abs(aspect))) > 0.9 ? narrow : wide;
    const m = i % 4 === 0 ? seal[i % seal.length] : choices[i % choices.length];
    if (m === p.m) continue;
    const fitted = fit(shape, m, center, (p.deg * Math.PI) / 180 + p.m.tangent - m.tangent, aspect);
    if (fitted) result.push(fitted);
  }
  return result;
}
// Find a compact set of strokes aimed at the most conspicuous thin seams.
// Probe inward from a real uncovered sample rather than the polygon centroid.
export async function seamPoses(shape: Shape, pool: Material[], alpha: Float32Array, seed: number, tick: Checkpoint) {
  const { grid, contrast } = shape;
  if (!contrast) return [];
  const hot: number[] = [];
  const exposure = (i: number) => contrast[i] * (1 - alpha[i * 4 + 3]);
  for (let i = 0; i < contrast.length; i++) if (exposure(i) > 0.085) hot.push(i);
  hot.sort((i, j) => exposure(j) - exposure(i));
  const samples: Vec2[] = [];
  const random = randomSource(seed);
  const poses: Pose[] = [];
  for (const i of hot) {
    const p = cell(grid, i);
    if (samples.some(q => Math.hypot(p.x - q.x, p.y - q.y) < grid.step * 6)) continue;
    samples.push(p);
    const targetFocus = nearestFocus(p, shape);
    const angle = Math.atan2(targetFocus.y - p.y, targetFocus.x - p.x);
    for (let k = 0; k < 320; k++) {
      const dir = angle + (random() - 0.5) * Math.PI;
      const radius = shape.extent * (0.006 + random() ** 2 * 0.24);
      const at = { x: p.x + radius * Math.cos(dir), y: p.y + radius * Math.sin(dir) };
      const m = pool[Math.floor(random() ** 1.6 * pool.length)];
      const pose = fit(shape, m, at, k % 3 ? dir + Math.PI - m.tip : random() * 2 * Math.PI, Math.exp((random() - 0.5) * 3.15));
      if (!pose) continue;
      const dx = p.x - pose.x,
        dy = p.y - pose.y;
      const u = (dx * pose.cos + dy * pose.sin) / pose.sx - m.originX;
      const v = (dy * pose.cos - dx * pose.sin) / pose.sy - m.originY;
      if (u < 0 || v < 0 || u >= m.width || v >= m.height) continue;
      const j = (Math.floor(v) * m.width + Math.floor(u)) * 4;
      if (m.rgba[j + 3] > 100 && Math.max(m.rgba[j], m.rgba[j + 1], m.rgba[j + 2]) < 55) poses.push(pose);
    }
    const pause = tick('optimize', 320);
    if (pause) await pause;
    if (samples.length >= 12) break;
  }
  return poses;
}
