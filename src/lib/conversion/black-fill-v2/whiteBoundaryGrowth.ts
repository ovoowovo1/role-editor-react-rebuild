import { contained, place } from './compositor';
import { findRims, polygonSides, poseKey } from './edgeBands';
import { type Checked, precisionGrid } from './precision';
import type { Grid, Material, Pose, Shape } from './types';
import { evalBlockUnderCurWasm, getBlackFillWasmSync } from './wasmKernel';

interface BoundaryBlock {
  edge: number;
  stack: Pose[];
}
interface RankedBoundary extends BoundaryBlock {
  score: number;
}

/** An outside white lip may be translucent even when the body is already
 * hidden by the current white sink. Consider a paired understroke as well
 * as a single lip. Coarse/fine screening ranks marginal gain; independent
 * exact precision validation retains the existing artifact floor. */
export function createWhiteBoundaryGrowth(
  shape: Shape,
  material: Material,
  threshold: number,
  cyanLimit: number,
  minScale: number,
  cap: number,
  maxLeakRatio: number
) {
  let placements: BoundaryBlock[] | undefined;
  let source: Checked | undefined;
  let pending: Pose[][] = [];
  let fineGrid: Grid | undefined;

  const build = (): BoundaryBlock[] => {
    const result: BoundaryBlock[] = [];
    const rims = findRims([material], true, threshold).slice(0, 3);
    const edges = polygonSides(shape);
    const seen = new Set<string>();
    for (let ei = 0; ei < edges.length; ei++) {
      const edge = edges[ei],
        c = Math.cos(edge.angle),
        s = Math.sin(edge.angle);
      for (const rim of rims)
        for (const normal of [0.4, 0.6, 0.8, 1])
          for (const ratio of [2.4, 4.85]) {
            const alongX = Math.abs(Math.cos(rim.angle)) > 0.7;
            const wide = Math.min(normal * ratio, (edge.len * 0.96) / Math.max(1, rim.length), 4.95);
            if (Math.min(wide, normal) < minScale || wide < normal * 0.201) continue;
            const sx = alongX ? wide : normal,
              sy = alongX ? normal : wide;
            const localAngle = Math.atan2(sy * Math.sin(rim.angle), sx * Math.cos(rim.angle));
            const span = rim.length * Math.hypot(sx * Math.cos(rim.angle), sy * Math.sin(rim.angle));
            const count = Math.max(1, Math.ceil(edge.len / Math.max(0.5, span * 0.65)));
            for (let j = 0; j < count; j++) {
              const inset = normal * 0.7;
              const along = Math.min(edge.len - span * 0.505, Math.max(span * 0.505, ((j + 0.5) * edge.len) / count));
              if (along < 0) continue;
              const pose = place(
                material,
                { x: edge.a.x + c * along - s * inset, y: edge.a.y + s * along + c * inset },
                sx,
                sy,
                edge.angle - localAngle,
                rim.pivot
              );
              const key = poseKey(pose);
              if (seen.has(key)) continue;
              seen.add(key);
              if (contained(pose, shape)) result.push({ edge: ei, stack: [pose] });
            }
          }
    }
    return result;
  };

  return (current: Checked): Pose[] | null => {
    if (source === current) return pending.shift() ?? null;
    source = current;
    pending = [];
    const wasm = getBlackFillWasmSync();
    const room = cap - current.stack.length;
    if (!wasm || room < 1) return null;
    placements ??= build();
    if (!placements.length) return null;

    const screen = (grid: Grid) => {
      const rgba = new Uint8Array(grid.zone.length * 4),
        opaque = new Float32Array(grid.zone.length);
      wasm.composite(current.stack, grid, rgba);
      for (let i = 0; i < opaque.length; i++) opaque[i] = rgba[i * 4 + 3] === 255 ? 1 : 0;
      const evaluate = (stack: Pose[]) => evalBlockUnderCurWasm(stack, grid, rgba, opaque, null, threshold, cyanLimit);
      const base = evaluate([]);
      return (stack: Pose[]) => {
        const m = evaluate(stack);
        return base && m && m.leakRatio <= Math.max(maxLeakRatio, base.leakRatio) ? m.coveredRatio - base.coveredRatio : -Infinity;
      };
    };
    const counts = new Set(current.stack.map(poseKey));
    const coarse = screen(shape.grid);
    const ranked: RankedBoundary[] = [];
    for (const p of placements) {
      if (counts.has(poseKey(p.stack[0]))) continue;
      for (const stack of room >= 2 ? [p.stack, [p.stack[0], { ...p.stack[0] }]] : [p.stack]) {
        const gain = coarse(stack);
        if (gain > 0) ranked.push({ edge: p.edge, stack, score: gain / stack.length });
      }
    }
    ranked.sort((a, b) => b.score - a.score);
    if (!ranked.length) return null;
    fineGrid ??= precisionGrid(shape, 2);
    const fine = screen(fineGrid);
    const viable = ranked
      .slice(0, 72)
      .flatMap(p => {
        const gain = fine(p.stack);
        return gain > 0 ? [{ ...p, score: gain / p.stack.length }] : [];
      })
      .sort((a, b) => b.score - a.score);
    const options: Pose[][] = [];
    for (const count of [1, 2]) {
      const seenEdges = new Set<number>(),
        best: RankedBoundary[] = [];
      for (const p of viable) {
        if (p.stack.length !== count || seenEdges.has(p.edge)) continue;
        seenEdges.add(p.edge);
        best.push(p);
      }
      for (const n of [1, 2, 4]) {
        const stack = best.slice(0, n).flatMap(p => p.stack);
        if (stack.length && stack.length <= room) options.push(stack);
      }
    }
    const keys = new Set<string>();
    const screened: { stack: Pose[]; score: number }[] = [];
    for (const stack of options) {
      const key = stack.map(poseKey).join(';');
      if (keys.has(key)) continue;
      keys.add(key);
      const gain = fine(stack);
      if (gain > 0) screened.push({ stack, score: gain / stack.length ** 0.55 });
    }
    screened.sort((a, b) => b.score - a.score);
    pending = screened.slice(0, 3).map(p => p.stack.concat(current.stack));
    return pending.shift() ?? null;
  };
}
