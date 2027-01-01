import { rasterizeOptionToRgba } from '../decorationRaster';
import type { Vec2 } from '../pinOutlineGeometry';
import { sample } from './compositor';
import { BLACK_CHROMA_LIMIT } from './qualityValidator';
import type { Checkpoint, FillRequest, Material } from './types';

// Enclose the support of each nontransparent texel including both bilinear taps.
function envelope(points: Vec2[]): Vec2[] {
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  function half() {
    const result: Vec2[] = [];
    for (const p of points) {
      while (result.length >= 2) {
        const a = result[result.length - 2],
          b = result[result.length - 1];
        if ((b.x - a.x) * (p.y - a.y) > (b.y - a.y) * (p.x - a.x)) break;
        result.pop();
      }
      result.push(p);
    }
    return result.slice(0, -1);
  }
  const lower = half();
  points.reverse();
  return lower.concat(half());
}

export function describe(part: FillRequest['parts'][number], request: FillRequest, minimumBlack = 12): Material | null {
  const r = rasterizeOptionToRgba(part, request.atlas);
  if (!r) return null;
  const { width: w, height: h, rgba } = r;
  let area = 0,
    black = 0,
    cx = 0,
    cy = 0,
    colorArea = 0,
    blocks = 0,
    rimLength = 0;
  const vertical = new Uint32Array(w);
  const bounds: Vec2[] = [];
  for (let y = 0; y < h; y++) {
    let lo = w,
      hi = -1,
      run = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4,
        a = rgba[i + 3];
      if (!a) {
        run = vertical[x] = 0;
        continue;
      }
      lo = Math.min(lo, x);
      hi = x;
      area += a / 255;
      const max = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
      if (max > request.options.blackThreshold || max - Math.min(rgba[i], rgba[i + 1], rgba[i + 2]) > BLACK_CHROMA_LIMIT) {
        run = vertical[x] = 0;
        if (a > 32) {
          cx += x;
          cy += y;
          colorArea++;
        }
      } else if (a >= 245) {
        black++;
        rimLength = Math.max(rimLength, ++run, ++vertical[x]);
        if (x && y && rgba[i - 1] > 244 && rgba[i - w * 4 + 3] > 244 && rgba[i - w * 4 - 1] > 244) blocks++;
      } else run = vertical[x] = 0;
    }
    if (hi >= lo) for (const x of [lo - 1, hi + 1]) for (const v of [y - 1, y + 1]) bounds.push({ x: r.originX + x + 0.5, y: r.originY + v + 0.5 });
  }
  if (black < minimumBlack) return null;
  const core = {
    x: r.originX + (colorArea ? cx / colorArea + 0.5 : w / 2),
    y: r.originY + (colorArea ? cy / colorArea + 0.5 : h / 2)
  };
  const hull = envelope(bounds);
  let far = 0,
    long = 0,
    tip = 0,
    tangent = 0;
  for (let i = 0; i < hull.length; i++) {
    const p = hull[i],
      q = hull[(i + 1) % hull.length];
    const dist = Math.hypot(p.x - core.x, p.y - core.y),
      len = Math.hypot(p.x - q.x, p.y - q.y);
    if (dist > far) {
      far = dist;
      tip = Math.atan2(p.y - core.y, p.x - core.x);
    }
    if (len > long) {
      long = len;
      tangent = Math.atan2(q.y - p.y, q.x - p.x);
    }
  }
  const density = area / (w * h);
  const quality = ((black + blocks) / area) * Math.sqrt(density) * Math.min(1, Math.sqrt(black / 140));
  return {
    ...r,
    part,
    hull,
    core,
    pivot: core,
    area,
    colorArea,
    quality,
    blackArea: black,
    rimLength,
    ratio: 1,
    tip,
    tangent
  };
}

/** Different jobs need different silhouettes, independent of camp or asset IDs. */
export function materialRoles(pool: Material[]) {
  function top(score: (m: Material) => number) {
    return pool
      .slice()
      .sort((a, b) => score(b) - score(a))
      .slice(0, 3);
  }
  const efficiency = (m: Material) => m.blackArea / (m.blackArea + m.colorArea);
  const wide = top(m => m.blackArea * efficiency(m) * m.quality);
  const narrow = top(m => (m.rimLength / Math.sqrt(m.area)) * efficiency(m) * m.quality);
  const seal = top(m => (1 - m.ratio) * efficiency(m) * m.quality);
  return { wide, narrow, seal };
}

// Fit the next (smaller) opaque silhouette over this material's chromatic core.
// Search for a fixed point of the contraction; chaining it leaves only one terminal debt.
export function fitContraction(m: Material, threshold: number) {
  if (!m.colorArea) {
    m.ratio = 0;
    return;
  }
  const color: Vec2[] = [];
  const pixel = new Float64Array(4);
  for (let y = 0; y < m.height; y += 0.5)
    for (let x = 0; x < m.width; x += 0.5) {
      sample(m, x, y, pixel);
      const hi = Math.max(pixel[0], pixel[1], pixel[2]);
      if (pixel[3] >= 70 && (hi > threshold + 4 || hi - Math.min(pixel[0], pixel[1], pixel[2]) > 13)) color.push({ x, y });
    }
  const x0 = m.core.x - m.originX - 0.5,
    y0 = m.core.y - m.originY - 0.5;
  color.sort((a, b) => Math.hypot(b.x - x0, b.y - y0) - Math.hypot(a.x - x0, a.y - y0));
  for (let k = 0; k <= 22; k++) {
    const ratio = 0.5 + k * 0.02;
    for (const ix of [0, -1, 1, -2, 2, -3, 3, -4, 4])
      for (const iy of [0, -1, 1, -2, 2, -3, 3]) {
        const x = x0 + ix * m.width * 0.035,
          y = y0 + iy * m.height * 0.035;
        let ok = true;
        for (const p of color) {
          sample(m, x + (p.x - x) / ratio, y + (p.y - y) / ratio, pixel);
          if (pixel[3] < 241) {
            ok = false;
            break;
          }
        }
        if (ok) {
          m.pivot = { x: x + m.originX + 0.5, y: y + m.originY + 0.5 };
          m.ratio = ratio;
          return;
        }
      }
  }
}

export async function materials(request: FillRequest, tick: Checkpoint): Promise<Material[]> {
  const pool: Material[] = [];
  for (const part of request.parts) {
    const m = describe(part, request);
    if (m) pool.push(m);
    const pause = tick('analyze');
    if (pause) await pause;
  }
  const shortlist = pool.sort((a, b) => b.quality - a.quality).slice(0, 24);
  for (const m of shortlist) {
    fitContraction(m, request.options.blackThreshold);
    const pause = tick('analyze');
    if (pause) await pause;
  }
  return shortlist.sort((a, b) => (1 - b.ratio) * b.quality - (1 - a.ratio) * a.quality || b.quality - a.quality);
}

/** Collect pure-black, long-straight-rim, and narrow-tip specialists for underlay sealing
 * without altering the primary shortlist order used by beam search. */
export async function rimSpecialistMaterials(request: FillRequest, basePool: readonly Material[], tick: Checkpoint): Promise<Material[]> {
  const byCode = new Map(basePool.map(m => [m.part.code, m]));
  const all: Material[] = [...basePool];
  for (const part of request.parts) {
    if (byCode.has(part.code)) continue;
    const m = describe(part, request, 8);
    if (m) {
      byCode.set(part.code, m);
      all.push(m);
    }
    const pause = tick('analyze');
    if (pause) await pause;
  }
  const eff = (m: Material) => m.blackArea / Math.max(1, m.blackArea + m.colorArea);
  const picked: Material[] = [];
  const seen = new Set<string>();
  const addTop = (list: Material[], count: number) => {
    let added = 0;
    for (const m of list) {
      if (seen.has(m.part.code)) continue;
      seen.add(m.part.code);
      picked.push(m);
      if (++added >= count) break;
    }
  };
  addTop(
    all
      .filter(m => m.blackArea >= 16)
      .sort((a, b) => (b.colorArea === 0 ? 1 : 0) - (a.colorArea === 0 ? 1 : 0) || eff(b) - eff(a) || b.blackArea - a.blackArea),
    2
  );
  addTop(
    all.slice().sort((a, b) => b.rimLength * eff(b) - a.rimLength * eff(a)),
    2
  );
  addTop(
    all.slice().sort((a, b) => (b.rimLength / Math.sqrt(Math.max(1, b.area))) * eff(b) - (a.rimLength / Math.sqrt(Math.max(1, a.area))) * eff(a)),
    2
  );
  addTop(basePool.slice(0, 4), 4);
  return picked.slice(0, 10);
}
