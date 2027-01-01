import { contained, place, sample, toWorld } from './compositor';
import { packPoses, type ThirdBackend } from './thirdGpu';
import { planes } from './thirdOptimize';
import type { Grid, Pose, Shape } from './types';
import { batchShader } from './whiteBatchShader';
import { cornersOf, localRegion, snapInside } from './whiteRegions';

function prepare(source: Pose) {
  const { width: w, height: h, rgba } = source.m;
  const tex = new Float32Array((w + 2) * (h + 2) * 4);
  for (let i = 0; i < w * h; i++) {
    const k = 4 * ((1 + Math.floor(i / w)) * (w + 2) + (i % w) + 1);
    const alpha = rgba[4 * i + 3];
    for (let c = 0; c < 3; c++) tex[k + c] = rgba[4 * i + c] * alpha;
    tex[k + 3] = alpha;
  }
  return tex;
}

// Screen alternatives in parallel; every published stack still passes the
// uncapped-depth exact verifier. The CPU path uses the same sample pattern.
export async function batchDelta(
  front: Pose[],
  trial: Pose[],
  grid: Grid,
  stride: number,
  seed: number,
  backend?: ThirdBackend,
  checkpoint = async () => true
) {
  const n = front.length;
  if (!n || n > 500 || trial.length !== n || !Number.isInteger(stride) || stride < 1 || 96 % stride !== 0) throw Error('Invalid batch');
  const royal = front[0].m.part.code === 'royal_deco_47';
  const { width: w, height: h, zone, step } = grid;
  const cols = Math.ceil(w / 96),
    tiles = cols * Math.ceil(h / 96),
    side = 96 / stride;
  const pairs = front.flatMap((q, i) => [q, trial[i]]);
  const groups = Math.ceil((side * side) / 64);
  if (backend && tiles <= 65535) {
    const gpu = await backend.dispatch(d =>
      d.run(
        batchShader,
        [
          ['pairBins', tiles],
          ['pairDelta', groups, tiles]
        ],
        packPoses(pairs),
        prepare(front[0]),
        zone,
        [grid.x, grid.y, step, w, h, n, stride, seed, +royal],
        3 * n,
        tiles * 16,
        true
      )
    );
    if (gpu) return new Int32Array(gpu.buffer);
  }
  const out = new Int32Array(3 * n),
    taps = new Float64Array(96),
    ids = new Uint16Array(12);
  const rgba = new Float64Array(4);
  for (let b = 0; b < tiles; b++) {
    if (b % 16 === 0 && !(await checkpoint())) return null;
    const left = (b % cols) * 96,
      top = Math.floor(b / cols) * 96;
    const nearby: number[] = [];
    const near = (q: Pose) => {
      const r = (Math.abs(q.sx) + Math.abs(q.sy)) * 14 + step * 48;
      return Math.abs(grid.x + (left + 48) * step - q.x) <= r && Math.abs(grid.y + (top + 48) * step - q.y) <= r;
    };
    for (let i = 0; i < n; i++) if (near(front[i]) || near(trial[i])) nearby.push(i);
    for (let j = 0; j < side * side; j++) {
      let rnd = Math.imul(j + 234545 * b + seed * 2345321, 2654435761);
      rnd = Math.imul(rnd ^ (rnd >>> 16), 0x7feb352d) >>> 0;
      const x = left + (j % side) * stride + (rnd % stride),
        y = top + Math.floor(j / side) * stride + ((rnd >>> 16) % stride);
      if (x >= w || y >= h) continue;
      const z = zone[y * w + x];
      if (z !== 1 && z !== 3) continue;
      let count = 0,
        opaque = 0;
      for (const i of nearby) {
        const k = count * 8;
        for (let t = 0; t < 2; t++) {
          const q = pairs[2 * i + t],
            dx = grid.x + (x + 0.5) * step - q.x,
            dy = grid.y + (y + 0.5) * step - q.y;
          sample(q.m, (dx * q.cos + dy * q.sin) / q.sx - q.m.originX - 0.5, (dy * q.cos - dx * q.sin) / q.sy - q.m.originY - 0.5, rgba);
          if (rgba[3] <= 1.02) rgba.fill(0);
          taps.set(rgba, k + 4 * t);
        }
        if (!taps[k + 3] && !taps[k + 7]) continue;
        ids[count++] = i;
        if (taps[k + 3] >= 255) opaque++;
        if (count === 12 || opaque === 2) break;
      }
      if (!count) continue;
      let solid = 0,
        leak = 0,
        cyan = 0;
      for (let change = -1; change < count; change++) {
        let r = 0,
          g = 0,
          blue = 0,
          a = 0;
        for (let h = count - 1; h >= 0; h--) {
          const k = 8 * h + (h === change ? 4 : 0),
            alpha = taps[k + 3];
          if (!alpha) continue;
          const back = a * (1 - alpha / 255),
            sum = alpha + back;
          r = Math.round((taps[k] * alpha + r * back) / sum);
          g = Math.round((taps[k + 1] * alpha + g * back) / sum);
          blue = Math.round((taps[k + 2] * alpha + blue * back) / sum);
          a = Math.round(sum);
        }
        const lo = Math.min(r, g, blue),
          diff = Math.max(r, g, blue) - lo;
        const s = +(z === 1 && a >= 245 && lo >= 239 && diff <= 16);
        const l = +(a >= 24 && (lo < 231 || diff > 20)),
          c = +(!royal && (Math.min(g, blue) - r) * a > 36 * 255);
        if (change === -1) {
          solid = s;
          leak = l;
          cyan = c;
          continue;
        }
        const k = 3 * ids[change];
        out[k] += s - solid;
        out[k + 1] += l - leak;
        out[k + 2] += c - cyan;
      }
    }
  }
  return out;
}

export async function tuneWhite(
  stack: Pose[],
  shape: Shape,
  grid: Grid,
  backend: ThirdBackend,
  checkpoint: () => Promise<boolean>,
  round: number,
  passes = 1200
) {
  const front = stack.slice().reverse(),
    common = planes(shape),
    outline = cornersOf(shape);
  const regions = front.map(q => (common.length ? common : localRegion(q, outline)));
  const third = front[0].m.part.code === 'third_deco_45';
  // In a tightly overlapped convex fan even one exposed cyan tap can
  // invalidate the whole stack. Screen smaller sets at full resolution.
  const denseFan = third && common.length > 0;
  if (denseFan) passes = Math.min(passes, 320);
  const pivot = third ? { x: -5.5, y: 0 } : { x: 0, y: 7.5 };
  let seed = 12349 + round * 573;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 4294967296 - 0.5) * 2;
  };
  const previous: (Pose | undefined)[] = front.map(() => undefined);
  for (let it = 0; it < passes; it++) {
    // Shorter batches on fallback so that verification and progressive
    // previews continue even without hardware acceleration.
    if (!backend.available) passes = Math.min(passes, it + 24);
    if (it % 4 === 0 && !(await checkpoint())) return null;
    const fine = it >= passes * 0.75;
    const rate = [0.07, 0.025, 0.012, 0.004][(denseFan ? Math.floor(it / 4) : it) % 4] * (fine ? 0.55 : 1);
    const trial = front.map((p, i) => {
      if (denseFan && (it + i) % 4 !== 0) return p;
      const pos = toWorld(p, pivot),
        angle = Math.atan2(p.sin, p.cos);
      const last = previous[i];
      if (last) {
        const old = toWorld(last, pivot);
        const next = place(
          p.m,
          { x: 2 * pos.x - old.x, y: 2 * pos.y - old.y },
          Math.max(0.05, 2 * p.sx - last.sx),
          Math.max(0.05, 2 * p.sy - last.sy),
          2 * angle - Math.atan2(last.sin, last.cos),
          pivot
        );
        if (contained(next, shape) || snapInside(next, shape, regions[i])) return next;
      }
      // Translate toward the nearest supporting edge without changing
      // the angle. Smaller steps let overlapping rim layers advance together.
      if ((it + i) % 11 === 0) {
        let gap = Infinity,
          dx = 0,
          dy = 0;
        for (const [u, v, b] of regions[i])
          for (const h of p.m.hull) {
            const point = toWorld(p, h);
            const distance = b - u * point.x - v * point.y;
            if (distance < gap) {
              gap = distance;
              dx = u;
              dy = v;
            }
          }
        if (gap > 0.002 && Number.isFinite(gap)) {
          const move = Math.min(gap - 0.001, Math.min(p.sx, p.sy) * 4) * [0.05, 0.25, 1][it % 3];
          const q = place(p.m, { x: pos.x + move * dx, y: pos.y + move * dy }, p.sx, p.sy, angle, pivot);
          if (contained(q, shape)) return q;
        }
      }
      const dist = Math.min(p.sx, p.sy) * rate * 2;
      const mode = (it + i) % 7;
      const u = mode === 0 || mode >= 4 ? dist * rand() : 0,
        v = mode === 1 || mode >= 4 ? dist * rand() : 0;
      const sx = Math.max(0.05, p.sx * (1 + (mode === 2 || mode >= 5 ? rate * rand() : 0)));
      const sy = Math.max(0.05, p.sy * (1 + (mode === 3 || mode >= 5 ? rate * rand() : 0)));
      const q = place(p.m, { x: pos.x + u, y: pos.y + v }, sx, sy, angle + (mode >= 4 ? rate * rand() * 0.33 : 0), pivot);
      return contained(q, shape) || snapInside(q, shape, regions[i]) ? q : p;
    });
    const delta = await batchDelta(
      front,
      trial,
      grid,
      denseFan || it >= passes - Math.min(96, passes * 0.15) ? 1 : fine ? 2 : 3,
      seed % 1000,
      backend,
      checkpoint
    );
    if (!delta) return null;
    for (let i = 0; i < front.length; i++) {
      const [gain, leak, cyan] = [delta[3 * i], delta[3 * i + 1], delta[3 * i + 2]];
      previous[i] = undefined;
      if (cyan <= 0 && leak <= 0 && gain - (fine ? 32 : 12) * leak > 1) {
        previous[i] = front[i];
        front[i] = trial[i];
      }
    }
  }
  // A coarse trial can expose cyan between samples. Undo just the changes
  // that reduce cyan when rolled back, then check interactions again.
  if (third) {
    const original = stack.slice().reverse();
    for (let pass = 0; pass < 8; pass++) {
      if (!(await checkpoint())) return null;
      const undo = await batchDelta(front, original, grid, 1, 0, backend, checkpoint);
      if (!undo) return null;
      let changed = false;
      for (let i = 0; i < front.length; i++) {
        const [gain, leak, cyan] = [undo[3 * i], undo[3 * i + 1], undo[3 * i + 2]];
        if (front[i] === original[i] || cyan > 0) continue;
        if (cyan === 0 && (leak >= 0 || gain < 64 * leak)) continue;
        front[i] = original[i];
        changed = true;
      }
      if (!changed) break;
    }
  }
  return front.reverse();
}
