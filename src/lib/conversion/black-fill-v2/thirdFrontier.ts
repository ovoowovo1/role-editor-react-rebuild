import { gapMap } from './adaptiveFill';
import { contained, place, toWorld } from './compositor';
import { poseKey } from './edgeBands';
import type { Checked } from './precision';
import type { Grid, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

// Work from the actual solid/uncovered interface. A single connected gap can
// wrap the whole polygon, so rank local stretches instead of its bounding box.
export function createThirdFrontier(shape: Shape, grid: Grid, threshold: number, cyan: number, cap: number) {
  let source: Checked | undefined;
  let queue: Pose[][] = [];
  let round = 0;
  let gaps: ReturnType<typeof gapMap> | undefined;
  const { width, height, step } = grid;
  const corners = shape.polygon;
  return (best: Checked, cells: Uint8Array): Pose[] | null => {
    const wasm = getBlackFillWasmSync();
    if (!wasm || !best.stack.length || best.stack.length > cap) return null;
    const stalled = source === best;
    if (!stalled) {
      source = best;
      queue = [];
      gaps = undefined;
    }
    if (queue.length) return queue.shift()!;
    const turn = round++;
    // After exhausting a batch, steer the next pass toward a different
    // sample of the largest remaining component (even gapMap seeds).
    let focus: ReturnType<ReturnType<typeof gapMap>> | null = null;
    if (stalled) {
      if (!gaps) gaps = gapMap(grid, cells, 4);
      focus = gaps(turn * 2);
    }
    const seen = new Set(best.stack.map(poseKey));
    const ranked: { pose: Pose; index: number; score: number }[] = [];
    const stride = 6;
    for (let index = 0; index < best.stack.length; index++) {
      const p = best.stack[index];
      if (p.m.part.code !== 'third_deco_45') continue;
      const center = toWorld(p, p.m.core);
      let peak = 0,
        dx = 0,
        dy = 0;
      for (const vertex of p.m.hull) {
        const point = toWorld(p, vertex);
        const x = Math.floor((point.x - grid.x) / step),
          y = Math.floor((point.y - grid.y) / step);
        if (x < stride || y < stride || x + stride >= width || y + stride >= height) continue;
        let gaps = 0,
          solid = 0;
        for (const offset of [-stride, 0, stride])
          for (const row of [-stride, 0, stride]) {
            const cell = cells[(y + row) * width + x + offset];
            if (cell === 1) gaps++;
            if (cell === 2) solid++;
          }
        if (!solid || !gaps) continue;
        const corner = corners.some(q => Math.hypot(q.x - point.x, q.y - point.y) < step * 64);
        const score = gaps * (corner ? 2 : 1);
        if (score <= peak) continue;
        peak = score;
        dx = point.x - center.x;
        dy = point.y - center.y;
      }
      const length = Math.hypot(dx, dy);
      if (!length) continue;
      const angle = focus ? Math.atan2(focus.at.y - center.y, focus.at.x - center.x) : Math.atan2(dy, dx) + [0, 0.35, -0.35, 0.8, -0.8][turn % 5];
      const rotation = ([0, 1, -1, 2, -2][Math.floor(turn / 5) % 5] * Math.PI) / 180;
      for (const distance of [2, 6, 14, 32]) {
        const d = distance * step * (1 + (turn % 3) * 0.2);
        const pose = place(p.m, { x: center.x + d * Math.cos(angle), y: center.y + d * Math.sin(angle) }, p.sx, p.sy, (p.deg * Math.PI) / 180 + rotation);
        const key = poseKey(pose);
        if (seen.has(key) || !contained(pose, shape)) continue;
        seen.add(key);
        const gain = wasm.scorePoseRim(pose, grid, cells, true, threshold, cyan);
        if (gain > 0) {
          const distanceToGap = focus ? Math.hypot(center.x - focus.at.x, center.y - focus.at.y) : 0;
          ranked.push({ pose, index, score: (gain * peak) / (1 + distanceToGap) });
        }
      }
    }
    ranked.sort((a, b) => b.score - a.score);
    const used = new Set<number>();
    const picks = ranked
      .filter(({ index }) => {
        if (used.has(index)) return false;
        used.add(index);
        return true;
      })
      .slice(0, 8);
    for (const n of [8, 4, 2]) {
      if (picks.length >= n && best.stack.length + n <= cap) queue.push([...picks.slice(0, n).map(p => p.pose), ...best.stack]);
    }
    for (const { pose, index } of picks) {
      if (best.stack.length < cap) queue.push([pose, ...best.stack]);
      const moved = best.stack.slice();
      moved[index] = pose;
      queue.push(moved);
    }
    return queue.shift() ?? null;
  };
}
