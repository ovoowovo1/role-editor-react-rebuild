import { cell } from './shapeAnalysis';
import { composite, contained, footprint, place, toWorld } from './compositor';
import { randomSource } from './layoutGenerator';
import { isColorLeak, isExposed, isSolidBlack, visibleFlags } from './qualityValidator';
import type { Checkpoint, Grid, Pose, Shape } from './types';

export type Screening = 'geometry' | 'spill' | 'colour' | 'coverage' | 'visible' | 'neutral' | 'eligible';
type Delta = { black: number; leak: number; visible: number; exposed: number; loss: number };
const empty = (): Delta => ({ black: 0, leak: 0, visible: 0, exposed: 0, loss: 0 });

// Match the validator's premultiplied backdrop and black/colour thresholds.
// This filter cannot authorize publication; line history and connected areas
// are still checked by the full validator.
function measureWindow(bytes: Uint8Array, local: Grid, left: number, top: number, shape: Shape, limit: number) {
  const { grid: g, backdropRgba: bg } = shape;
  const d = empty();
  for (let y = 0; y < local.height; y++) {
    let i = (y + top) * g.width + left;
    for (let x = 0, k = y * local.width * 4; x < local.width; x++, i++, k += 4) {
      const alpha = bytes[k + 3];
      if (!g.zone[i] && alpha >= 8) return null;
      if (g.zone[i] !== 1) continue;
      const r = bytes[k],
        green = bytes[k + 1],
        b = bytes[k + 2],
        j = i * 4;
      if (isSolidBlack(r, green, b, alpha, limit)) d.black++;
      if (isColorLeak(r, green, b, alpha, limit)) d.leak++;
      const flags = visibleFlags(r, green, b, alpha, limit, bg, j);
      if (flags) d.visible++;
      if (isExposed(flags)) d.exposed++;
      if (bg && alpha < 255) {
        const hi = Math.max(bg[j], bg[j + 1], bg[j + 2]);
        const strength = Math.max(hi - limit, hi - Math.min(bg[j], bg[j + 1], bg[j + 2])) / 255;
        d.loss += (strength * (1 - alpha / 255)) ** 2;
      }
    }
  }
  return d;
}

export function screenChange(a: Delta, b: Delta | null): Screening {
  if (!b) return 'spill';
  if (b.leak > a.leak) return 'colour';
  if (b.black < a.black) return 'coverage';
  if (b.exposed > a.exposed || b.visible > a.visible || b.loss > a.loss + 1e-12) return 'visible';
  if (a.black === b.black && a.exposed === b.exposed && a.visible === b.visible && a.leak === b.leak) return 'neutral';
  return 'eligible';
}

export function microPose(p: Pose, dx: number, dy: number, sx: number, sy: number, turnDegrees: number) {
  const c = toWorld(p, p.m.core);
  return place(p.m, { x: c.x + dx, y: c.y + dy }, sx, sy, ((p.deg + turnDegrees) * Math.PI) / 180);
}

// Bound the sample window by actual atlas extents, including bilinear taps.
function windowFor(poses: Pose[], g: Grid) {
  let left = g.width,
    top = g.height,
    right = 0,
    bottom = 0;
  for (const p of poses) {
    const m = p.m;
    for (const x of [m.originX - 1, m.originX + m.width + 1]) {
      for (const y of [m.originY - 1, m.originY + m.height + 1]) {
        const point = toWorld(p, { x, y });
        const u = (point.x - g.x) / g.step,
          v = (point.y - g.y) / g.step;
        left = Math.min(left, Math.floor(u));
        right = Math.max(right, Math.ceil(u));
        top = Math.min(top, Math.floor(v));
        bottom = Math.max(bottom, Math.ceil(v));
      }
    }
  }
  left = Math.max(0, left);
  top = Math.max(0, top);
  const width = Math.min(right, g.width) - left,
    height = Math.min(bottom, g.height) - top;
  if (width <= 0 || height <= 0 || width * height > 500000) return;
  const local = { ...g, width, height, x: g.x + left * g.step, y: g.y + top * g.step };
  return { local, left, top };
}

export async function guardedNeighborhood(
  stack: Pose[],
  shape: Shape,
  limit: number,
  tick: Checkpoint,
  seed: number,
  size: number,
  submit: (poses: Pose[], changed: number, middle: boolean) => Promise<boolean>,
  count?: (reason: Screening) => void
) {
  const g = shape.grid,
    rand = randomSource(seed);
  const pixels = composite(stack, g);
  // Reservoir sample uncovered cells, favouring visible colour over transparent gaps.
  let target = -1,
    total = 0;
  for (let i = 0; i < g.zone.length; i++) {
    if (g.zone[i] !== 1) continue;
    const k = i * 4,
      r = pixels[k],
      b = pixels[k + 2],
      green = pixels[k + 1],
      a = pixels[k + 3];
    if (isSolidBlack(r, green, b, a, limit)) continue;
    const weight = visibleFlags(r, green, b, a, limit, shape.backdropRgba, k) ? 12 : 1;
    total += weight;
    if (rand() * total < weight) target = i;
  }
  if (target < 0) return;
  const aim = cell(g, target);
  const nearby = stack
    .map((p, index) => {
      let distance = Infinity,
        at = aim;
      footprint(p, g, (i, c) => {
        if (g.zone[i] !== 1 || !isSolidBlack(c[0], c[1], c[2], c[3], limit)) return;
        const q = cell(g, i),
          d = (q.x - aim.x) ** 2 + (q.y - aim.y) ** 2;
        if (d < distance) {
          distance = d;
          at = q;
        }
      });
      return { index, distance, at };
    })
    .filter(o => Number.isFinite(o.distance))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, size);
  // Keep every occluding layer in place while probing the next. Retain an
  // individual fallback in case the combined move fails full verification.
  let working = stack.slice();
  const steps: Pose[][] = [];
  for (const { index, at } of nearby) {
    const p = working[index],
      choices: Pose[] = [];
    const direction = Math.atan2(aim.y - at.y, aim.x - at.x);
    const radius = Math.max(g.step, Math.hypot(p.m.width * p.sx, p.m.height * p.sy) / 2);
    for (let j = 0; j < 18; j++) {
      const theta = j < 6 ? direction : rand() * Math.PI * 2;
      const d = g.step * (j < 6 ? [0.125, 0.25, 0.5, 1, 0.25, 0.5][j] : 0.03 + 0.9 * rand() ** 2);
      const f = d / radius;
      const sx = p.sx * (j < 4 ? 1 : j < 6 ? 1 + f : 1 + (rand() * 2 - 1) * f);
      const sy = p.sy * (j < 4 ? 1 : j < 6 ? 1 + f : 1 + (rand() * 2 - 1) * f);
      const turn = j < 6 ? 0 : (rand() * 2 - 1) * Math.min(0.7, (f * 180) / Math.PI);
      const q = microPose(p, d * Math.cos(theta), d * Math.sin(theta), sx, sy, turn);
      if (contained(q, shape)) choices.push(q);
      else count?.('geometry');
    }
    const box = windowFor([p, ...choices], g);
    if (!box) continue;
    const { local, left, top } = box;
    const buffer = new Uint8Array(local.width * local.height * 4);
    const below = composite(working.slice(0, index), local, buffer.slice());
    const above = working.slice(index + 1);
    function evaluate(q: Pose) {
      buffer.set(below);
      composite([q], local, buffer);
      composite(above, local, buffer);
      return measureWindow(buffer, local, left, top, shape, limit);
    }
    const before = evaluate(p);
    if (!before) continue;
    let best: Pose | undefined,
      score = 0;
    for (const q of choices) {
      const pause = tick('patch', 1);
      if (pause) await pause;
      const after = evaluate(q),
        reason = screenChange(before, after);
      count?.(reason);
      if (!after || reason !== 'eligible') continue;
      const gain = after.black - before.black + 4 * (before.visible - after.visible) + 3 * (before.exposed - after.exposed) + 6 * (before.leak - after.leak);
      if (gain > score) {
        score = gain;
        best = q;
      }
    }
    if (best) {
      working = working.slice();
      working[index] = best;
      steps.push(working);
    }
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (await submit(steps[i], i + 1, false)) return;
  }
  // Test a neighbouring insertion only where the same material overlaps.
  // Moving a single layer changes compositing only inside its own footprint.
  for (const { index } of nearby.slice(0, 2)) {
    const p = stack[index],
      box = windowFor([p], g);
    if (!box) continue;
    const { local, left, top } = box,
      buf = new Uint8Array(local.width * local.height * 4);
    const evaluate = (poses: Pose[]) => measureWindow(composite(poses, local, buf.fill(0)), local, left, top, shape, limit);
    const before = evaluate(stack);
    if (!before) continue;
    for (const shift of [-1, 1, -2, 2]) {
      const slot = index + shift;
      if (slot <= 0 || slot >= stack.length - 1) continue;
      const pause = tick('patch', 1);
      if (pause) await pause;
      const trial = stack.slice();
      trial.splice(index, 1);
      trial.splice(slot, 0, p);
      const reason = screenChange(before, evaluate(trial));
      count?.(reason);
      if (reason === 'eligible' && (await submit(trial, 1, true))) return;
    }
  }
}
