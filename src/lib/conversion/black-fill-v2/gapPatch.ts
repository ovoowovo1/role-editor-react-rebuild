import { composite, contained, place } from './compositor';
import { BLACK, measure } from './qualityValidator';
import { rimGaps, rimPoses } from './rimSearch';
import type { Checkpoint, Material, Pose, Shape } from './types';

export interface GapPatchOptions {
  stack: Pose[];
  shape: Shape;
  pool: Material[];
  threshold: number;
  budget: number;
  tick: Checkpoint;
  /** Return true if the candidate stack was accepted and became the new current stack. */
  accept: (candidate: Pose[]) => Promise<boolean>;
  maxRounds?: number;
  samplesPerRound?: number;
  materialLimit?: number;
  seed?: number;
}

interface UncoveredComponent {
  cx: number;
  cy: number;
  w: number;
  h: number;
  cells: number;
}

function findUncoveredComponents(stack: Pose[], shape: Shape, threshold: number): UncoveredComponent[] {
  const g = shape.grid;
  const n = g.zone.length;
  const mask = new Uint8Array(n);
  measure(composite(stack, g), g, threshold, mask);
  const seen = new Uint8Array(n);
  const comps: UncoveredComponent[] = [];
  const queue: number[] = [];

  for (let start = 0; start < n; start++) {
    if (seen[start] || g.zone[start] !== 1 || (mask[start] & BLACK) !== 0) continue;
    seen[start] = 1;
    queue.length = 0;
    queue.push(start);
    let minX = g.width;
    let maxX = 0;
    let minY = g.height;
    let maxY = 0;
    let sumX = 0;
    let sumY = 0;

    for (let q = 0; q < queue.length; q++) {
      const idx = queue[q];
      const x = idx % g.width;
      const y = (idx - x) / g.width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      sumX += x;
      sumY += y;

      if (x > 0) {
        const nb = idx - 1;
        if (!seen[nb] && g.zone[nb] === 1 && (mask[nb] & BLACK) === 0) {
          seen[nb] = 1;
          queue.push(nb);
        }
      }
      if (x + 1 < g.width) {
        const nb = idx + 1;
        if (!seen[nb] && g.zone[nb] === 1 && (mask[nb] & BLACK) === 0) {
          seen[nb] = 1;
          queue.push(nb);
        }
      }
      if (y > 0) {
        const nb = idx - g.width;
        if (!seen[nb] && g.zone[nb] === 1 && (mask[nb] & BLACK) === 0) {
          seen[nb] = 1;
          queue.push(nb);
        }
      }
      if (y + 1 < g.height) {
        const nb = idx + g.width;
        if (!seen[nb] && g.zone[nb] === 1 && (mask[nb] & BLACK) === 0) {
          seen[nb] = 1;
          queue.push(nb);
        }
      }
    }

    const count = queue.length;
    const cx = g.x + (sumX / count + 0.5) * g.step;
    const cy = g.y + (sumY / count + 0.5) * g.step;
    comps.push({
      cx,
      cy,
      w: Math.max(g.step, (maxX - minX + 1) * g.step),
      h: Math.max(g.step, (maxY - minY + 1) * g.step),
      cells: count,
    });
  }

  return comps.sort((a, b) => b.cells - a.cells);
}

/**
 * Second-stage micro-dot gap patcher: targets remaining uncovered connected components directly
 * with small multi-scale poses centered on each gap centroid (for sharp corners and narrow tips).
 */
export async function insertMicroDotPatches(
  opts: Pick<GapPatchOptions, 'stack' | 'shape' | 'pool' | 'threshold' | 'budget' | 'tick' | 'accept' | 'materialLimit'>
): Promise<Pose[]> {
  const { shape, pool, threshold, budget, tick, accept, materialLimit = 6 } = opts;
  let current = opts.stack.slice();
  if (!pool.length || current.length >= budget) return current;

  const materials = pool
    .slice(0, Math.max(1, materialLimit))
    .filter((m) => m.width > 0 && m.height > 0);
  if (!materials.length) return current;

  const scales = [1.0, 0.72, 0.52, 0.36, 0.25];
  const angles = [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4];

  for (let round = 0; round < 12 && current.length < budget; round++) {
    const comps = findUncoveredComponents(current, shape, threshold).slice(0, 24);
    if (!comps.length) break;

    let added = false;
    for (const comp of comps) {
      if (current.length >= budget) break;
      const targetSize = Math.max(shape.grid.step * 2, Math.hypot(comp.w, comp.h) * 0.7);
      let patched = false;

      for (const m of materials) {
        if (patched || current.length >= budget) break;
        const baseScale = targetSize / Math.max(1, Math.min(m.width, m.height));
        for (const sf of scales) {
          if (patched || current.length >= budget) break;
          const s = Math.max(0.02, baseScale * sf);
          for (const rot of angles) {
            const pose = place(m, { x: comp.cx, y: comp.cy }, s, s, rot);
            if (!contained(pose, shape)) continue;
            const pause = tick('patch', 1);
            if (pause) await pause;
            const candidate = [pose, ...current];
            if (await accept(candidate)) {
              current = candidate;
              added = true;
              patched = true;
              break;
            }
          }
        }
      }
    }

    if (!added) break;
  }

  return current;
}

/**
 * Dynamically insert small edge-aligned patch layers generated from `rimGaps` + `rimPoses`
 * underneath the current stack when coverage is below target and budget remains,
 * followed by `insertMicroDotPatches` for remaining corner/tip gaps.
 */
export async function insertGapPatches(opts: GapPatchOptions): Promise<Pose[]> {
  const {
    shape,
    pool,
    threshold,
    budget,
    tick,
    accept,
    maxRounds = 6,
    samplesPerRound = 120,
    materialLimit = 10,
    seed = 7919,
  } = opts;
  let current = opts.stack.slice();
  if (!pool.length || current.length >= budget) return current;

  const materials = pool.slice(0, Math.max(1, materialLimit));
  for (let round = 0; round < maxRounds && current.length < budget; round++) {
    const gaps = rimGaps(current, shape, threshold);
    if (!gaps.length) break;
    const poses = rimPoses(shape, gaps, materials, seed + round * 137, samplesPerRound);
    if (!poses.length) break;

    let added = false;
    for (const pose of poses) {
      if (current.length >= budget) break;
      const pause = tick('patch', 1);
      if (pause) await pause;
      // Paint underneath the existing stack so safe inner layers stay intact.
      const candidate = [pose, ...current];
      if (await accept(candidate)) {
        current = candidate;
        added = true;
      }
    }
    if (!added) break;
  }

  if (current.length < budget) {
    current = await insertMicroDotPatches({
      stack: current,
      shape,
      pool,
      threshold,
      budget,
      tick,
      accept,
      materialLimit: Math.min(6, Math.max(1, materialLimit)),
    });
  }

  return current;
}
