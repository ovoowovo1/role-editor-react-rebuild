import { composite, contained, place, toWorld } from './compositor';
import { criticalSamples, refits } from './criticalSamples';
import { materialRoles } from './materialGeometry';
import { contract } from './occlusionPlanner';
import { isSolidBlack, lossless, type Verified } from './qualityValidator';
import { rimPoses } from './rimSearch';
import type { Checkpoint, Grid, Material, Pose, Shape } from './types';

interface Layout {
  stack: Pose[];
  verified: Verified;
}

function black(p: Uint8Array, j: number, threshold: number) {
  return isSolidBlack(p[j], p[j + 1], p[j + 2], p[j + 3], threshold);
}

// A prefix and a flattened suffix let us screen a changed interval without
// repainting all the untouched layers. Rounding here is only a heuristic.
function screen(stack: Pose[], grid: Grid, threshold: number) {
  const below: Uint8Array[] = [new Uint8Array(4 * grid.zone.length)];
  for (const pose of stack) below.push(composite([pose], grid, below[below.length - 1].slice()));
  const above: Uint8Array[] = [];
  above[stack.length] = below[0];
  const required: number[] = [];
  const full = below[stack.length];
  for (let i = 0; i < grid.zone.length; i++) if (grid.zone[i] === 1 && black(full, i * 4, threshold)) required.push(i * 4);
  const visibility = new Float64Array(stack.length);
  for (let i = stack.length - 1; i >= 0; i--) {
    const top = above[i + 1],
      out = composite([stack[i]], grid);
    for (let j = 0; j < out.length; j += 4) {
      const a = top[j + 3] / 255,
        b = ((1 - a) * out[j + 3]) / 255;
      if (!b) {
        out[j] = top[j];
        out[j + 1] = top[j + 1];
        out[j + 2] = top[j + 2];
        out[j + 3] = top[j + 3];
        continue;
      }
      if (grid.zone[j / 4] === 1) visibility[i] += b;
      for (let c = j; c < j + 3; c++) out[c] = Math.round((top[c] * a + out[c] * b) / (a + b));
      out[j + 3] = Math.round(255 * (a + b));
    }
    above[i] = out;
  }
  const buffer = below[0].slice();
  function plausible(start: number, end: number, insert: Pose[]) {
    const top = above[end];
    buffer.set(below[start]);
    composite(insert, grid, buffer);
    for (const j of required) {
      if (top[j + 3] === 255) continue;
      const a = top[j + 3] / 255,
        b = ((1 - a) * buffer[j + 3]) / 255;
      if (a + b < 244 / 255) return false;
      for (let c = j; c < j + 3; c++) buffer[c] = Math.round((top[c] * a + buffer[c] * b) / (a + b));
      buffer[j + 3] = 255;
      if (!black(buffer, j, threshold + 1)) return false;
    }
    return true;
  }
  return { plausible, visibility };
}

// Two strokes can touch on the canvas even if placed many steps apart.
// Keep the neighbour at its own depth, leaving intervening poses untouched.
function* neighbours(stack: Pose[], index: number, shape: Shape, holes: { x: number; y: number }[]) {
  if (!holes.length) return;
  const target = holes[0];
  const near = stack
    .map((p, j) => {
      const c = toWorld(p, p.m.core);
      const distance = Math.hypot(target.x - c.x, target.y - c.y) / Math.sqrt(p.m.area * Math.abs(p.sx * p.sy));
      return { p, j, distance };
    })
    .filter(a => a.j !== index && a.distance < 1.6)
    .sort((a, b) => a.distance - b.distance);
  for (const { p, j } of near.slice(0, 10)) {
    const start = Math.min(index, j),
      end = Math.max(index, j) + 1;
    for (const q of refits(p, holes, shape)) {
      const insert = stack.slice(start + 1, end - 1);
      if (j < index) insert.unshift(q);
      else insert.push(q);
      yield { start, end, insert };
    }
  }
}

function replacements(group: Pose[], alternatives: Material[], shape: Shape) {
  const centers = group.map(p => toWorld(p, p.m.core));
  const mean = { x: 0, y: 0 };
  for (const c of centers) {
    mean.x += c.x / group.length;
    mean.y += c.y / group.length;
  }
  const poses: Pose[] = [];
  const anchor = group.reduce((a, b) => (area(a) > area(b) ? a : b));
  function area(p: Pose) {
    return p.m.area * Math.abs(p.sx * p.sy);
  }
  for (const p of group) {
    poses.push(p);
    const center = toWorld(p, p.m.core);
    for (const scale of [1.04, 1.16, 1.35]) {
      for (const at of [center, mean]) {
        const q = place(p.m, at, p.sx * scale, p.sy * scale, (p.deg * Math.PI) / 180);
        if (contained(q, shape)) poses.push(q);
      }
    }
  }
  for (const m of alternatives) {
    if (m === anchor.m) continue;
    const scale = Math.sqrt(area(anchor) / m.area);
    for (const f of [1.1, 1.4]) {
      const p = place(m, mean, scale * f, scale * f, (anchor.deg * Math.PI) / 180 + anchor.m.tangent - m.tangent);
      if (contained(p, shape)) poses.push(p);
    }
  }
  return poses;
}

function* proposals(group: Pose[], alternatives: Material[], shape: Shape): Generator<Pose[]> {
  if (group.length === 1) {
    yield [];
    return;
  }
  if (group.length < 4) {
    for (const p of replacements(group, alternatives, shape)) yield [p];
    return;
  }
  const first = replacements(group.slice(0, 2), alternatives, shape);
  const second = replacements(group.slice(2), alternatives, shape);
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    const a = first[i % first.length],
      b = second[i % second.length];
    yield [a, b];
    yield [b, a];
  }
}

// Two low-contribution edge underlays can sit far apart in painter order.
// Rebuild their union with a single new rim fitted to both sets of critical
// samples, preserving the depth of every surviving stroke.
async function rebuildWeakRimPairs(
  stack: Pose[],
  shape: Shape,
  pool: Material[],
  constraints: { x: number; y: number }[][],
  counts: Uint32Array,
  order: number[],
  tick: Checkpoint,
  permits: (trial: Pose[], start: number, end: number) => boolean,
  accept: (trial: Pose[]) => Promise<boolean>
) {
  if (stack.length < 8 || !shape.outline.length) return false;
  const eligible = order.filter(i => counts[i] > 0 && counts[i] <= 96).slice(0, 24);
  const pairs: { i: number; j: number; center: { x: number; y: number }; spread: number }[] = [];
  for (let a = 0; a < eligible.length; a++)
    for (let b = a + 1; b < eligible.length; b++) {
      const i = eligible[a],
        j = eligible[b];
      const points = constraints[i].concat(constraints[j]);
      if (!points.length) continue;
      const center = points.reduce((sum, p) => ({ x: sum.x + p.x / points.length, y: sum.y + p.y / points.length }), {
        x: 0,
        y: 0
      });
      const spread = Math.max(...points.map(p => Math.hypot(p.x - center.x, p.y - center.y)));
      if (spread < shape.extent * 0.12) pairs.push({ i, j, center, spread });
    }
  pairs.sort((a, b) => a.spread - b.spread);
  let exactTrials = 0;
  for (const { i, j, center, spread } of pairs.slice(0, 12)) {
    let near = shape.outline[0],
      distance = Infinity;
    for (const sample of shape.outline) {
      const d = Math.hypot(sample.point.x - center.x, sample.point.y - center.y);
      if (d < distance) {
        near = sample;
        distance = d;
      }
    }
    const gaps = [
      {
        x: near.point.x,
        y: near.point.y,
        angle: near.angle,
        span: Math.max(shape.extent / 36, spread * 2),
        priority: 1
      }
    ];
    const keep = stack.filter((_, k) => k !== i && k !== j);
    for (let pass = 0; pass < 5; pass++) {
      // The candidates are fitted to real hull geometry, not a fabricated tile.
      const pause = tick('optimize', 1600);
      if (pause) await pause;
      const candidates = rimPoses(shape, gaps, pool, 1234 + pass * 137, 1600);
      for (let k = 0; k < candidates.length; k++) {
        if (k % 32 === 0) {
          const pause = tick('optimize');
          if (pause) await pause;
        }
        const pose = candidates[k];
        const trial = [pose, ...keep];
        if (!permits(trial, 0, stack.length)) continue;
        // The coarse interval screen can reject a valid fine-pixel repair;
        // bounded exact checks are authoritative for this narrow fallback.
        if (await accept(trial)) return true;
        if (++exactTrials >= 24) return false;
      }
    }
  }
  return false;
}

/** Work only on a verified snapshot. A successful splice invalidates every
 * dependency and marginal cost, so restart from the new painter order. */
export async function compactLayout(
  initial: Layout,
  shape: Shape,
  pool: Material[],
  threshold: number,
  tick: Checkpoint,
  validate: (stack: Pose[]) => Promise<Verified | null>,
  publish: (layout: Layout) => void
) {
  const { wide, narrow, seal } = materialRoles(pool);
  const alternatives = Array.from(new Set([...wide, ...narrow, ...seal]));
  let current = initial;
  while (current.stack.length > 1) {
    const { stack, verified } = current;
    const { plausible, visibility } = screen(stack, shape.grid, threshold);
    const { constraints, counts, permits } = await criticalSamples(stack, verified, threshold, tick);
    const order = stack.map((_, i) => i).sort((i, j) => counts[i] - counts[j] || visibility[i] - visibility[j]);
    async function accept(trial: Pose[]) {
      const candidate = await validate(trial);
      if (!candidate || !lossless(verified, candidate)) return false;
      candidate.result.originalLayerCount = verified.result.originalLayerCount;
      candidate.result.referenceLayerCount = Math.max(verified.result.referenceLayerCount ?? 0, stack.length);
      current = { stack: trial, verified: candidate };
      publish(current);
      return true;
    }
    async function attempt(start: number, end: number, insert: Pose[]) {
      const trial = [...stack.slice(0, start), ...insert, ...stack.slice(end)];
      if (!permits(trial, start, end) || !plausible(start, end, insert)) return false;
      return accept(trial);
    }
    for (const size of [1, 2, 3, 4]) {
      for (const i of order) {
        if (i + size > stack.length && size !== 2) continue;
        const group = stack.slice(i, i + size);
        if (group.length === size)
          for (const insert of proposals(group, alternatives, shape)) {
            const pause = tick('optimize', 1);
            if (pause) await pause;
            if (await attempt(i, i + size, insert)) break;
          }
        if (stack !== current.stack) break;
        if (size === 2) {
          for (const { start, end, insert } of neighbours(stack, i, shape, constraints[i])) {
            const pause = tick('optimize', 1);
            if (pause) await pause;
            if (await attempt(start, end, insert)) break;
          }
          if (stack !== current.stack) break;
        }
      }
      if (stack !== current.stack) break;
    }
    if (stack !== current.stack) continue;
    for (let i = stack.length - 2; i >= 0 && stack.length - i <= 48; i--) {
      const p = stack[i];
      for (const ratio of [p.m.ratio - 0.04, p.m.ratio - 0.08, p.m.ratio - 0.12]) {
        const pause = tick('optimize', 1);
        if (pause) await pause;
        const tail = contract(p, shape, Math.max(0.4, ratio));
        if (tail.length < stack.length - i && (await attempt(i, stack.length, tail))) break;
      }
      if (stack !== current.stack) break;
    }
    if (stack === current.stack && (await rebuildWeakRimPairs(stack, shape, pool, constraints, counts, order, tick, permits, accept))) continue;
    if (stack === current.stack) break;
  }
  return current;
}
