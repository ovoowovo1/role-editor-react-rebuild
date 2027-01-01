import { place } from './compositor';
import type { Grid, Material, Pose, Shape } from './types';
import { compressionStages } from './whiteCompression';
import { cornersOf, localRegion, snapInside } from './whiteRegions';

export type Score = (p: Float32Array, n: number, stride: number, seed: number, penalty: number) => Promise<Float32Array>;
export const tileSize = 96;
export function texture(m: Material) {
  const t = new Float32Array(17 * 25 * 2);
  for (let i = 0; i < 345; i++) {
    const j = ((1 + Math.floor(i / 15)) * 17 + (i % 15) + 1) * 2;
    t[j] = m.rgba[i * 4 + 3] / 255;
    t[j + 1] = t[j] * (1 - m.rgba[i * 4] / 255);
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
      const X = (p[k] + 0.5 * (sx * c - sy * d) - grid.x) / side,
        Y = (p[k + 1] + 0.5 * (sx * d + sy * c) - grid.y) / side;
      const w = (8 * Math.abs(sx)) / side,
        h = (12 * Math.abs(sy)) / side;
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

function loss(t: number, cyan: number, fill: boolean, pen: number) {
  const err = Math.max(0, cyan - 0.019 * (pen >= 1000 ? 1 - t : 1));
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
          cyan = 0,
          size = 0;
        for (let l = start; l < end && t > 0.0001; l++) {
          const k = ids[l],
            dx = X - p[k],
            dy = Y - p[k + 1],
            c = p[k + 4],
            s = p[k + 5];
          const u = (dx * c + dy * s) / p[k + 2] + 6.5,
            v = (dy * c - dx * s) / p[k + 3] + 10.5;
          if (u <= -1 || u >= 15 || v <= -1 || v >= 23) continue;
          const ix = Math.floor(u),
            iy = Math.floor(v),
            fx = u - ix,
            fy = v - iy;
          const a = 2 * (ix + 1 + 17 * (iy + 1));
          const top = tex[a] + fx * (tex[a + 2] - tex[a]),
            bot = tex[a + 34] + fx * (tex[a + 36] - tex[a + 34]);
          const alpha = top + fy * (bot - top);
          if (alpha <= 0.004) continue;
          const ct = tex[a + 1] + fx * (tex[a + 3] - tex[a + 1]),
            cb = tex[a + 35] + fx * (tex[a + 37] - tex[a + 35]);
          hits[size++] = k;
          hits[size++] = t;
          hits[size++] = cyan;
          hits[size++] = u;
          hits[size++] = v;
          hits[size++] = (1 - fy) * (tex[a + 2] - tex[a]) + fy * (tex[a + 36] - tex[a + 34]);
          hits[size++] = (1 - fy) * (tex[a + 3] - tex[a + 1]) + fy * (tex[a + 37] - tex[a + 35]);
          hits[size++] = bot - top;
          hits[size++] = cb - ct;
          cyan += t * (ct + fy * (cb - ct));
          t *= 1 - alpha;
        }
        // The verifier inspects unpremultiplied colour. Near transparent
        // edges, lower the allowed premultiplied cyan with opacity.
        let dc = 2 * pen * Math.max(0, cyan - 0.019 * (pen >= 1000 ? 1 - t : 1));
        let dt = (z === 1 && t > 0.017 ? 1 / (1 + 40 * (t - 0.017)) : 0) + (pen >= 1000 ? 0.019 * dc : 0);
        if (pen >= 2000) {
          dc = 2 * (pen - 2000) * Math.max(0, cyan - 0.042 * (1 - t));
          dt = (z === 1 && t > 0.032 ? 1 / (1 + 20 * (t - 0.032)) : 0) + 0.042 * dc;
        }
        const base = loss(t, cyan, z === 1, pen);
        if (pen === -2) {
          const slot = (b % n) * 6,
            opacity = 1 - t;
          const tinted = cyan > 0.052 * opacity;
          if (opacity > 0.08 && tinted) g[slot + 2]++;
          if (z === 1 && (t > 0.036 || tinted)) g[slot + 3]++;
          continue;
        }
        if (pen < 0) g[(b % n) * 6 + 2] += Math.max(0, cyan - 0.055);
        let nt = t,
          nc = cyan;
        for (let h = size - 9; h >= 0; h -= 9) {
          const k = hits[h],
            before = hits[h + 1],
            color = hits[h + 2];
          const bt = nt > 0.0001 ? t / nt : 0,
            bc = nt > 0.0001 ? (cyan - nc) / nt : 0.2;
          if (pen < 0) {
            const risk = Math.max(0, color + bc * before - 0.055) - Math.max(0, cyan - 0.055);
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
            u = hits[h + 3] - 1,
            v = hits[h + 4] - 10.5;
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

export function planes(shape: Shape) {
  const points = shape.polygon;
  const out: number[][] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i],
      b = points[(i + 1) % points.length];
    let x = a.y - b.y,
      y = b.x - a.x;
    const d = Math.hypot(x, y);
    if (!d) continue;
    x /= d;
    y /= d;
    if (x * (shape.focus.x - a.x) + y * (shape.focus.y - a.y) > 0) {
      x = -x;
      y = -y;
    }
    const c = x * a.x + y * a.y;
    if (points.some(v => x * v.x + y * v.y > c + 1e-6)) return [];
    if (!out.some(e => Math.abs(e[0] - x) + Math.abs(e[1] - y) < 1e-7)) out.push([x, y, c]);
  }
  return out;
}

// Project Adam's step about the lip pivot onto the convex target in
// translation, log scale and rotation jointly. Keep the old feasible pose
// when the projection cannot converge.
function adjust(p: Float32Array, k: number, v: Float64Array, hull: Material['hull'], edges: number[][]) {
  const sx = p[k + 2],
    sy = p[k + 3],
    a = Math.atan2(p[k + 5], p[k + 4]),
    sc = Math.min(Math.abs(sx), Math.abs(sy));
  const x = p[k] - 5.5 * p[k + 4] * sx,
    y = p[k + 1] - 5.5 * p[k + 5] * sx;
  for (let r = 0; r < 12; r++) {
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
        z = wx * dx + wy * dy - edge[2] + 0.00175;
      for (const h of hull) {
        const xx = ex * (h.x + 5.5),
          yy = ey * h.y;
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
      p[k] = wx + 5.5 * c * ex;
      p[k + 1] = wy + 5.5 * s * ex;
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

export async function refineThird(
  shape: Shape,
  grid: Grid,
  m: Material,
  stack: Pose[],
  budget: number,
  checkpoint: () => Promise<boolean>,
  score: Score = cpuScore(grid, m, stack.length),
  rebuild = false,
  preview?: (trial: Pose[]) => Promise<void>,
  repair = false,
  staged: boolean | 'step' | 'polish' | 'balance' = false
) {
  const edges = planes(shape);
  if (stack.length > 2048 || stack.length < budget || m.part.code !== 'third_deco_45') return null;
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
  const gradual = staged === true && rebuild && budget <= 500 && n > budget;
  const stages =
    staged === 'balance'
      ? [
          [budget, 650, 0.012, 16, 2030],
          [budget, 440, 0.006, 12, 2150],
          [budget, 280, 0.002, 8, 2800]
        ]
      : staged === 'polish'
        ? [
            [budget, 240, 0.005, 12, 50],
            [budget, 240, 0.004, 8, 240],
            [budget, 240, 0.002, 6, 1200]
          ]
        : staged === 'step'
          ? [
              [budget, Math.max(160, 2 * (n - budget)), 0.009, 16, 8],
              [budget, 160, 0.006, 12, 90],
              [budget, 120, 0.003, 8, 600]
            ]
          : gradual
            ? compressionStages(n, budget, false, repair)
            : repair
              ? [
                  [n, 320, 0.014, 24, 5],
                  [1350, 520, 0.012, 16, 6],
                  [budget, 1250, 0.012, 16, 10],
                  [budget, 700, 0.008, 12, 95],
                  [budget, 360, 0.003, 8, 500]
                ]
              : rebuild
                ? [
                    [n, 700, 0.04, 24, 0.4],
                    [1500, 950, 0.024, 24, 1],
                    [1200, 990, 0.018, 16, 3],
                    [budget, 1180, 0.014, 16, 8],
                    [budget, 1100, 0.008, 12, 150],
                    [budget, 450, 0.003, 8, 500]
                  ]
                : [
                    [1500, 560, 0.007, 16, 80],
                    [1200, 560, 0.006, 16, 85],
                    [999, 560, 0.005, 12, 100],
                    [900, 460, 0.004, 12, 120],
                    [800, 460, 0.004, 12, 120],
                    [700, 460, 0.003, 12, 120],
                    [600, 460, 0.003, 12, 120],
                    [budget, 360, 0.003, 8, 400]
                  ];
  let last = 0;
  for (let stage = 0; stage < stages.length; stage++) {
    const [goal, iters, rate, stride, pen] = stages[stage],
      fine = stage >= stages.length - (rebuild ? 2 : 1);
    const target = Math.max(budget, goal),
      initial = n;
    if (!gradual && !fine && target >= n && (!rebuild || stage > 0)) continue;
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
        let at = rebuild ? 0 : 12;
        for (let j = at + 1; j < n; j++) if (cost[j] < cost[at]) at = j;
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
      for (let j = fine || rebuild ? 0 : 12; j < n; j++) {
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
    // Wave pruning can reach the budget early and skip the penultimate stage.
    if (preview && n <= budget && (rebuild ? stage === stages.length - 2 : !fine)) {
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

    if (rebuild && !trial.every((pose, i) => snapInside(pose, shape, regions?.[n - 1 - i] ?? edges))) return null;
    return trial;
  }
}
