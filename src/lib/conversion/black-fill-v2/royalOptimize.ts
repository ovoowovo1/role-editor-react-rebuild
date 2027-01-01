import { contained, place } from './compositor';
import { gradients } from './royalShaders';
import type { ThirdBackend } from './thirdGpu';
import { planes } from './thirdOptimize';
import type { Grid, Material, Pose, Shape } from './types';
import { compressionStages } from './whiteCompression';
import { cornersOf, localRegion, snapInside } from './whiteRegions';

export type Score = (p: Float32Array, n: number, stride: number, seed: number, penalty: number) => Promise<Float32Array>;
export const tileSize = 96;
export function texture(m: Material) {
  const t = new Float32Array(23 * 19 * 2);
  for (let i = 0; i < 357; i++) {
    const j = ((1 + Math.floor(i / 21)) * 23 + (i % 21) + 1) * 2;
    t[j] = m.rgba[i * 4 + 3] / 255;
    t[j + 1] = t[j] * (Math.max(0, 246 - m.rgba[i * 4 + 2]) / 255);
  }
  return t;
}

// Bin the transformed, bilinearly padded sprite bounds in painter order.
export function bins(grid: Grid, capacity: number) {
  const s = tileSize,
    nx = Math.ceil(grid.width / s),
    ny = Math.ceil(grid.height / s);
  const counts = new Int32Array(nx * ny);
  const ids = new Int32Array(nx * ny * capacity);
  return (p: Float32Array, n: number) => {
    counts.fill(0);
    const side = s * grid.step;
    for (let i = 0; i < n; i++) {
      const k = 6 * i,
        sx = p[k + 2],
        sy = p[k + 3],
        c = p[k + 4],
        d = p[k + 5];
      const X = (p[k] + -sy * d - grid.x) / side,
        Y = (p[k + 1] + sy * c - grid.y) / side;
      const w = (10.5 * Math.abs(sx)) / side,
        h = (8.5 * Math.abs(sy)) / side;
      const rx = Math.abs(c) * w + Math.abs(d) * h,
        ry = Math.abs(d) * w + Math.abs(c) * h;
      const pad = 0.5 * (Math.abs(c) + Math.abs(d)) + 0.0001;
      for (let y = Math.max(0, Math.floor(Y - ry)); y <= Math.min(ny - 1, Y + ry); y++)
        for (let x = Math.max(0, Math.floor(X - rx)); x <= Math.min(nx - 1, X + rx); x++) {
          const u = x + 0.5 - X,
            v = y + 0.5 - Y;
          if (Math.abs(c * u + d * v) > w + pad || Math.abs(c * v - d * u) > h + pad) continue;
          const b = y * nx + x;
          ids[b * capacity + counts[b]++] = k;
        }
    }
    return { ids, counts, nx };
  };
}

function loss(t: number, orange: number, fill: boolean, pen: number) {
  const err = Math.max(0, orange - (pen > 500 ? 0.012 : 0.021));
  return (fill ? 0.025 * Math.log1p(40 * Math.max(0, t - 0.017)) : 0) + pen * err * err;
}

// Store visible taps for one sample only. Reconstruct the suffix behind
// each tap to differentiate the composite and score a deletion in O(depth).
export function cpuScore(grid: Grid, m: Material, capacity: number): Score {
  const tex = texture(m),
    bin = bins(grid, capacity);
  const hits = new Float64Array(capacity * 9);
  const { width, height, step, zone } = grid;
  return async (p, n, stride, seed, pen) => {
    const { ids, counts, nx } = bin(p, n);
    const g = new Float32Array(n * 6);
    const side = tileSize / stride;
    for (let b = 0; b < counts.length; b++) {
      const start = b * capacity,
        end = start + counts[b];
      if (start === end) continue;
      const x0 = (b % nx) * tileSize,
        y0 = Math.floor(b / nx) * tileSize;
      for (let j = 0; j < side * side; j++) {
        let rnd = Math.imul(j + 234545 * b + seed * 2345321, 2654435761);
        rnd = Math.imul(rnd ^ (rnd >>> 16), 0x7feb352d) >>> 0;
        const x = x0 + (j % side) * stride + (rnd % stride),
          y = y0 + Math.floor(j / side) * stride + ((rnd >>> 16) % stride);
        if (x >= width || y >= height) continue;
        const z = zone[y * width + x];
        if (z !== 1 && z !== 3) continue;
        const X = grid.x + (x + 0.5) * step,
          Y = grid.y + (y + 0.5) * step;
        let t = 1,
          orange = 0,
          size = 0;
        for (let l = start; l < end && t > 0.0001; l++) {
          const k = ids[l],
            dx = X - p[k],
            dy = Y - p[k + 1],
            c = p[k + 4],
            s = p[k + 5];
          const u = (dx * c + dy * s) / p[k + 2] + 10.5,
            v = (dy * c - dx * s) / p[k + 3] + 6.5;
          if (u <= -1 || u >= 21 || v <= -1 || v >= 17) continue;
          const ix = Math.floor(u),
            iy = Math.floor(v),
            fx = u - ix,
            fy = v - iy;
          const a = 2 * (ix + 1 + 23 * (iy + 1));
          const top = tex[a] + fx * (tex[a + 2] - tex[a]),
            bot = tex[a + 46] + fx * (tex[a + 48] - tex[a + 46]);
          const alpha = top + fy * (bot - top);
          if (alpha <= 0.004) continue;
          const ct = tex[a + 1] + fx * (tex[a + 3] - tex[a + 1]),
            cb = tex[a + 47] + fx * (tex[a + 49] - tex[a + 47]);
          hits[size++] = k;
          hits[size++] = t;
          hits[size++] = orange;
          hits[size++] = u;
          hits[size++] = v;
          hits[size++] = (1 - fy) * (tex[a + 2] - tex[a]) + fy * (tex[a + 48] - tex[a + 46]);
          hits[size++] = (1 - fy) * (tex[a + 3] - tex[a + 1]) + fy * (tex[a + 49] - tex[a + 47]);
          hits[size++] = bot - top;
          hits[size++] = cb - ct;
          orange += t * (ct + fy * (cb - ct));
          t *= 1 - alpha;
        }
        let dt = z === 1 && t > 0.017 ? 1 / (1 + 40 * (t - 0.017)) : 0,
          dc = 2 * pen * Math.max(0, orange - (pen > 500 ? 0.012 : 0.021));
        if (pen >= 2000) {
          dc = 2 * (pen - 2000) * Math.max(0, orange - 0.026 * (1 - t));
          dt = (z === 1 && t > 0.032 ? 1 / (1 + 20 * (t - 0.032)) : 0) + 0.026 * dc;
        }
        const base = loss(t, orange, z === 1, pen);
        if (pen === -2) {
          const slot = (b % n) * 6,
            opacity = 1 - t;
          const tinted = orange > 0.035 * opacity;
          if (opacity > 0.08 && tinted) g[slot + 2]++;
          if (z === 1 && (t > 0.036 || tinted)) g[slot + 3]++;
          continue;
        }
        if (pen < 0) g[(b % n) * 6 + 2] += Math.max(0, orange - 0.018);
        let nt = t,
          nc = orange;
        for (let h = size - 9; h >= 0; h -= 9) {
          const k = hits[h],
            before = hits[h + 1],
            color = hits[h + 2];
          const bt = nt > 0.0001 ? t / nt : 0,
            bc = nt > 0.0001 ? (orange - nc) / nt : 0.2;
          if (pen < 0) {
            const risk = Math.max(0, color + bc * before - 0.018) - Math.max(0, orange - 0.018);
            g[k + 5] += Math.max(0, bt * before - 0.035) - Math.max(0, t - 0.035) + Math.max(0, risk) * 500;
            nt = before;
            nc = color;
            continue;
          }
          g[k + 5] += Math.max(0, loss(bt * before, color + bc * before, z === 1, pen) - base) + (before - nt) * 0.000001;
          nt = before;
          nc = color;
          if (!dt && !dc) continue;
          const da = -before * (bt * dt + bc * dc),
            de = before * dc;
          const du = hits[h + 5] * da + hits[h + 6] * de,
            dv = hits[h + 7] * da + hits[h + 8] * de;
          const gu = du / p[k + 2],
            gv = dv / p[k + 3],
            u = hits[h + 3] - 10.5,
            v = hits[h + 4] - 14;
          g[k] += -gu * p[k + 4] + gv * p[k + 5];
          g[k + 1] += -gu * p[k + 5] - gv * p[k + 4];
          g[k + 2] -= du * u;
          g[k + 3] -= dv * v;
          g[k + 4] += gu * v * p[k + 3] - gv * u * p[k + 2];
        }
      }
    }
    return g;
  };
}

// Project Adam's step about the lip pivot onto the convex target in
// translation, log scale and rotation jointly. Keep the old feasible pose
// when the projection cannot converge.
function adjust(p: Float32Array, k: number, v: Float64Array, hull: Material['hull'], edges: number[][]) {
  const sx = p[k + 2],
    sy = p[k + 3],
    a = Math.atan2(p[k + 5], p[k + 4]),
    sc = Math.min(Math.abs(sx), Math.abs(sy));
  const x = p[k] - 7.5 * p[k + 5] * sy,
    y = p[k + 1] + 7.5 * p[k + 4] * sy;
  for (let r = 0; r < 25; r++) {
    const c = Math.cos(a + 0.08 * v[4]),
      s = Math.sin(a + 0.08 * v[4]);
    let ex = Math.max(0.05, Math.min(5, Math.abs(sx) * Math.exp(0.19 * v[2])));
    let ey = Math.max(0.05, Math.min(5, Math.abs(sy) * Math.exp(0.13 * v[3])));
    ex = Math.sign(sx) * Math.min(ex, 4.993 * ey);
    ey = Math.sign(sy) * Math.min(ey, 4.993 * Math.abs(ex));
    const wx = x + sc * v[0],
      wy = y + sc * v[1];
    let err = 0,
      gx = 0,
      gy = 0,
      gs = 0,
      gt = 0,
      ga = 0;
    for (const edge of edges) {
      const dx = edge[0],
        dy = edge[1],
        u = c * dx + s * dy,
        b = c * dy - s * dx,
        z = wx * dx + wy * dy - edge[2] + 0.00085;
      for (const h of hull) {
        const xx = ex * h.x,
          yy = ey * (h.y - 7.5);
        const e = z + u * xx + b * yy;
        if (e <= err) continue;
        err = e;
        gx = dx * sc;
        gy = dy * sc;
        gs = 0.19 * u * xx;
        gt = 0.13 * b * yy;
        ga = 0.08 * (b * xx - u * yy);
        if (Math.abs(ex) <= 0.05001 && gs > 0) gs = 0;
        if (Math.abs(ey) <= 0.05001 && gt > 0) gt = 0;
      }
    }
    if (err < 0.00001) {
      p[k] = wx + 7.5 * s * ey;
      p[k + 1] = wy - 7.5 * c * ey;
      p[k + 2] = ex;
      p[k + 3] = ey;
      p[k + 4] = c;
      p[k + 5] = s;
      return;
    }
    const f = err / (gx * gx + gy * gy + gs * gs + gt * gt + ga * ga);
    v[0] -= gx * f;
    v[1] -= gy * f;
    v[2] -= gs * f;
    v[3] -= gt * f;
    v[4] -= ga * f;
  }
}

export async function refineRoyal(
  shape: Shape,
  grid: Grid,
  m: Material,
  stack: Pose[],
  budget: number,
  checkpoint: () => Promise<boolean>,
  score: Score = cpuScore(grid, m, stack.length),
  local = false,
  preview?: (trial: Pose[]) => Promise<void>,
  repair = false,
  staged: boolean | 'step' | 'polish' | 'balance' = false
) {
  const edges = planes(shape);
  if (stack.length > 2048 || stack.length < budget || m.part.code !== 'royal_deco_47') return null;
  const outline = edges.length ? [] : cornersOf(shape);
  const regions = edges.length
    ? null
    : stack
        .slice()
        .reverse()
        .map(q => localRegion(q, outline));
  let n = stack.length;
  const p = new Float32Array(n * 6),
    mom = new Float32Array(n * 10),
    cost = new Float64Array(n),
    v = new Float64Array(5);
  stack
    .slice()
    .reverse()
    .forEach((q, i) => {
      p.set([q.x, q.y, q.sx, q.sy, q.cos, q.sin], i * 6);
    });
  // Optimize the mixed layout before pruning. Increase colour protection
  // and sample density as the distance between neighbouring lips shrinks.
  const gradual = staged === true && !local && budget <= 500 && n > budget;
  const stages =
    staged === 'balance'
      ? [
          [budget, 650, 0.012, 12, 2030],
          [budget, 440, 0.006, 8, 2150],
          [budget, 280, 0.002, 6, 2800]
        ]
      : staged === 'polish'
        ? [
            [budget, 240, 0.005, 12, 50],
            [budget, 240, 0.004, 8, 240],
            [budget, 160, 0.002, 6, 900]
          ]
        : staged === 'step'
          ? [
              [budget, Math.max(160, 2 * (n - budget)), 0.009, 12, 8],
              [budget, 160, 0.006, 8, 90],
              [budget, 120, 0.003, 6, 600]
            ]
          : gradual
            ? compressionStages(n, budget, true, repair)
            : repair
              ? [
                  [n, 400, 0.016, 12, 2],
                  [1350, 600, 0.014, 12, 4],
                  [budget, 1400, 0.013, 8, 8],
                  [budget, 850, 0.008, 6, 80],
                  [budget, 600, 0.003, 4, 800]
                ]
              : local
                ? [
                    [budget, 96, 0.006, 12, 80],
                    [budget, 60, 0.003, 8, 500]
                  ]
                : regions
                  ? [
                      [n, 1050, 0.05, 12, 0.1],
                      [1500, 1200, 0.032, 12, 0.4],
                      [1200, 1300, 0.022, 8, 1],
                      [budget, 1500, 0.016, 8, 3],
                      [budget, 1150, 0.009, 6, 65],
                      [budget, 500, 0.004, 6, 600]
                    ]
                  : [
                      [n, 700, 0.04, 12, 0.4],
                      [1500, 950, 0.024, 12, 1],
                      [1200, 990, 0.018, 8, 3],
                      [budget, 1180, 0.014, 8, 8],
                      [budget, 1100, 0.008, 6, 150]
                    ];
  const corners = local ? [] : shape.polygon.filter(p => edges.reduce((n, [x, y, c]) => n + Number(Math.abs(x * p.x + y * p.y - c) < 1e-6), 0) >= 2);
  const reserved = new Uint8Array(n);
  let last = 0;
  for (let stage = 0; stage < stages.length; stage++) {
    const [goal, iters, rate, stride, pen] = stages[stage],
      fine = local || stage >= stages.length - (regions || repair || staged ? 2 : 1);
    const target = Math.max(budget, goal),
      initial = n;
    if (!gradual && stage > 0 && !fine && target >= n) continue;
    for (let i = 0; i < iters; i++) {
      if (performance.now() - last > 80) {
        if (!(await checkpoint())) return null;
        last = performance.now();
      }
      const g = await score(p, n, stride, i + 333, pen);
      if (gradual && i === 0) cost.fill(0);
      const lr = rate * (fine ? 1 - (0.94 * i) / iters : 1);
      const window = gradual ? 8 : 2;
      let remove = (i + 1) % window ? 0 : n - target - Math.round((initial - target) * (1 - (i + 1) / iters));
      for (let j = 0; j < n; j++) cost[j] += g[j * 6 + 5];
      while (remove-- > 0) {
        // Reserve the closest contributing lip to each corner. Recompute
        // after each deletion so a moved stamp can take over that corner.
        reserved.fill(0);
        for (const corner of corners) {
          let nearest = -1,
            distance = Infinity;
          for (let j = 0; j < n; j++) {
            if (!cost[j]) continue;
            const k = 6 * j;
            const x = p[k] - 7.5 * p[k + 5] * p[k + 3] - corner.x;
            const y = p[k + 1] + 7.5 * p[k + 4] * p[k + 3] - corner.y;
            if (x * x + y * y < distance) {
              distance = x * x + y * y;
              nearest = j;
            }
          }
          if (nearest >= 0 && distance < 0.25) reserved[nearest] = 1;
        }
        let at = -1;
        for (let j = 0; j < n; j++) if (!reserved[j] && (at < 0 || cost[j] < cost[at])) at = j;
        if (at < 0) return null;
        for (const [arr, size] of [
          [p, 6],
          [mom, 10],
          [cost, 1],
          [g, 6]
        ] as const)
          arr.copyWithin(at * size, (at + 1) * size, n * size);
        regions?.splice(at, 1);
        n--;
      }
      if ((i + 1) % window === 0) cost.fill(0);
      for (let j = 0; j < n; j++) {
        let moving = false;
        for (let h = 0; h < 5; h++) {
          const k = j * 10 + 2 * h,
            r = g[j * 6 + h];
          mom[k] = 0.8 * mom[k] + 0.2 * r;
          mom[k + 1] = 0.94 * mom[k + 1] + 0.06 * r * r;
          v[h] = (-lr * mom[k]) / (Math.sqrt(mom[k + 1]) + 0.00001);
          if (Math.abs(v[h]) > 1e-7) moving = true;
        }
        if (moving) adjust(p, 6 * j, v, m.hull, regions?.[j] ?? edges);
      }
    }
    if (preview && stage === stages.length - 2 && n <= budget) {
      const interim = snapshot();
      if (interim) await preview(interim);
      if (!(await checkpoint())) return null;
    }
  }
  return snapshot();
  function snapshot() {
    const trial = Array.from({ length: n }, (_, i) => {
      const k = (n - 1 - i) * 6;
      return place(m, { x: p[k], y: p[k + 1] }, p[k + 2], p[k + 3], Math.atan2(p[k + 5], p[k + 4]), { x: 0, y: 0 });
    });
    // Re-project only transforms displaced outside by editor quantization.
    for (let j = 0; j < trial.length; j++) {
      const pose = trial[j];
      if (local && !contained(pose, shape)) {
        // For non-convex outlines keep the existing feasible transform.
        trial[j] = stack[j];
        continue;
      }
      if (!snapInside(pose, shape, regions?.[n - 1 - j] ?? edges)) return null;
    }
    return trial.every(q => contained(q, shape)) ? trial : null;
  }
}

export function royalScore(grid: Grid, m: Material, backend: ThirdBackend): Score {
  const tex = texture(m),
    { x, y, step, width, height, zone } = grid;
  const tiles = Math.ceil(width / 96) * Math.ceil(height / 96);
  let cpu: Score | undefined;
  return async (p, n, stride, seed, penalty) => {
    const groups = Math.ceil((tiles * (96 / stride) ** 2) / 64);
    const raw = await backend.dispatch(d => {
      if (groups > 65535) throw Error('Royal grid exceeds dispatch limits');
      return d.run(
        gradients,
        [
          ['tile', tiles],
          ['render', groups]
        ],
        p,
        tex,
        zone,
        [x, y, step, width, height, n, stride, seed, penalty],
        6 * n,
        64 * tiles,
        true
      );
    });
    if (raw) return new Float32Array(raw.buffer);
    cpu ??= cpuScore(grid, m, p.length / 6);
    return cpu(p, n, stride, seed, penalty);
  };
}

export function royalLayout(shape: Shape, m: Material, count: number, turn = 2.399963) {
  const { focus, radius } = shape,
    edges = planes(shape);
  const out: Pose[] = [];
  for (let j = 0; j < count; j++) {
    const a = j * turn,
      c = Math.cos(a),
      s = Math.sin(a);
    const limit = Math.min(...edges.map(([u, v, b]) => (b - focus.x * u - focus.y * v) / Math.max(0.00001, c * u + s * v)));
    const r = radius * 0.77 * (limit / (radius * 0.77)) ** (j / count);
    const x = focus.x + c * r,
      y = focus.y + s * r;
    let sx = r * 0.08,
      sy = r * 0.12;
    for (let i = 0; i < 36; i++) {
      const q = place(m, { x, y }, Math.max(0.05, sx), Math.max(0.05, sy), a - Math.PI / 2, { x: 0, y: 7.5 });
      if (contained(q, shape)) {
        out.push(q);
        break;
      }
      sx *= 0.87;
      sy *= 0.93;
      if (sx < 0.043 && sy < 0.045) break;
    }
  }
  const rim: Pose[] = [];
  for (let i = 0; i < edges.length; i++) {
    const [nx, ny, k] = edges[i];
    const vs = shape.polygon.filter(p => Math.abs(nx * p.x + ny * p.y - k) < 0.00001).sort((a, b) => ny * (a.x - b.x) - nx * (a.y - b.y));
    const a = vs[0],
      b = vs[vs.length - 1];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    for (const depth of [0.245, 0.165, 0.101]) {
      for (let j = 0; j < Math.ceil(length / 0.32); j++) {
        const t = (j + 0.5) / Math.ceil(length / 0.32);
        const q = place(m, { x: a.x + (b.x - a.x) * t - depth * nx, y: a.y + (b.y - a.y) * t - depth * ny }, 0.067, 0.05, Math.atan2(ny, nx) - Math.PI / 2, {
          x: 0,
          y: 7.5
        });
        if (contained(q, shape)) rim.push(q);
      }
    }
  }
  return rim
    .reverse()
    .slice(0, 2048 - out.length)
    .concat(
      out.sort(
        (a, b) =>
          Math.hypot(b.x - 7.5 * b.sin * b.sy - focus.x, b.y + 7.5 * b.cos * b.sy - focus.y) -
          Math.hypot(a.x - 7.5 * a.sin * a.sy - focus.x, a.y + 7.5 * a.cos * a.sy - focus.y)
      )
    );
}
