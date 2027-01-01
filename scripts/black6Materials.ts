import { rasterizeOptionToRgba } from '../src/lib/conversion/decorationRaster';

import { place, sample, composite } from '../src/lib/conversion/black-fill-v2/compositor';
import { measure } from '../src/lib/conversion/black-fill-v2/qualityValidator';
import type { Pose, Material, Grid } from '../src/lib/conversion/black-fill-v2/types';
import sharp from 'sharp';
import { time, save, atlas, parts, legacy, catalog, code } from './black6Catalog';

const rows: any[] = [],
  links: any[] = [];
const grid: Grid = { x: -32, y: -32, width: 64, height: 64, step: 1, zone: new Uint8Array(4096).fill(1), total: 4096 };
const origin = { x: 0, y: 0 };
const poses = new Map<Material, Pose[]>();
for (const m of catalog) {
  const s = 32 / Math.sqrt(m.area);
  poses.set(
    m,
    Array.from({ length: 24 }, (_, i) => {
      const a = [1, 0.62, 1.55][i % 3],
        scale = i < 12 ? 0.78 : 1.02;
      return place(m, origin, (i % 2 ? -1 : 1) * s * a * scale, (s * scale) / a, (Math.floor(i / 3) * Math.PI) / 2);
    })
  );
}
for (const part of parts) {
  const m = catalog.find(m => m.part.code === part.code);
  const img = rasterizeOptionToRgba(part, atlas);
  if (!img) throw Error(part.code);
  const { width: w, height: h, rgba } = img;
  const black = new Uint8Array(w * h),
    dist = new Uint16Array(w * h),
    show = Buffer.alloc(w * h * 4);
  let thick = 0,
    curve = 0,
    line = 0,
    corner = 0;
  for (let i = 0; i < w * h; i++) {
    const k = 4 * i,
      hi = Math.max(rgba[k], rgba[k + 1], rgba[k + 2]);
    if (rgba[k + 3] >= 245 && hi <= 32 && hi - Math.min(rgba[k], rgba[k + 1], rgba[k + 2]) <= 12) black[i] = 1;
    show.writeUInt32BE((black[i] ? 0x10223400 : 0xef8a4600) + rgba[k + 3], k);
    if (black[i]) dist[i] = i % w && i >= w ? 1 + Math.min(dist[i - 1], dist[i - w]) : 1;
  }
  for (let i = w * h - 1; i >= 0; i--)
    if (black[i]) {
      dist[i] = Math.min(dist[i], i % w === w - 1 || i >= w * (h - 1) ? 1 : 1 + Math.min(dist[i + 1], dist[i + w]));
      thick = Math.max(thick, dist[i]);
    }
  const data = await sharp(show, { raw: { width: w, height: h, channels: 4 } })
    .png()
    .toBuffer();
  const base = {
    code: part.code,
    w,
    h,
    inV5: legacy.some(t => t.part.code === part.code),
    thumbnail: data.toString('base64')
  };
  if (!m) {
    rows.push({ ...base, black: 0, score: 0 });
    continue;
  }
  for (let i = 0; i < m.hull.length; i++) {
    const a = m.hull[i],
      b = m.hull[(i + 1) % m.hull.length],
      p = m.hull[(i + m.hull.length - 1) % m.hull.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y),
      turn = Math.acos(Math.max(-1, Math.min(1, ((a.x - p.x) * (b.x - a.x) + (a.y - p.y) * (b.y - a.y)) / (Math.hypot(a.x - p.x, a.y - p.y) * len))));
    let run = 0;
    for (let j = 0; j < len; j++) {
      const x = Math.floor(a.x + ((b.x - a.x) * j) / len - (2.5 * (b.y - a.y)) / len - m.originX);
      const y = Math.floor(a.y + ((b.y - a.y) * j) / len + (2.5 * (b.x - a.x)) / len - m.originY);
      const yes = x >= 0 && x < w && black[x + y * w];
      run = yes ? run + 1 : 0;
      line = Math.max(line, run);
      if (yes && j < 1) {
        curve += turn;
        if (turn > 0.65) corner++;
      }
    }
  }
  const b = place(m, origin, 32 / Math.sqrt(m.area), 32 / Math.sqrt(m.area), 0);
  const pixels = composite([b], grid),
    mask = new Uint8Array(4096);
  measure(pixels, grid, 32, mask);
  const debt = Array.from(mask.keys()).filter(i => mask[i] & 4);
  const offers = [];
  for (const [n, alternatives] of poses) {
    let best = 0,
      index = -1;
    const c = new Float64Array(4);
    for (let j = 0; j < alternatives.length; j++) {
      const q = alternatives[j];
      let paid = 0;
      for (const i of debt) {
        const x = (i % 64) - 31.5 - q.x,
          y = (i >> 6) - 31.5 - q.y;
        sample(n, (x * q.cos + y * q.sin) / q.sx - n.originX - 0.5, (y * q.cos - x * q.sin) / q.sy - n.originY - 0.5, c);
        if (c[3] >= 245) paid++;
      }
      if (paid > best) {
        best = paid;
        index = j;
      }
    }
    offers.push({ next: code(n), paid: debt.length ? best / debt.length : 1, index });
  }
  offers.sort((a, b) => b.paid - a.paid);
  links.push({ code: code(m), offers });
  const density = m.blackArea / m.area;
  const score = density * (0.4 + thick / Math.sqrt(m.area) + line / Math.sqrt(m.area) + 0.04 * curve + 0.06 * corner + 2 * (1 - m.ratio));
  rows.push({
    ...base,
    black: m.blackArea,
    density,
    thick,
    line,
    curve,
    corner,
    core: m.core,
    color: m.colorArea,
    ratio: m.ratio,
    closure: m.ratio < 1 ? Math.ceil(Math.log(0.1) / Math.log(m.ratio)) + 1 : null,
    score,
    partner: offers[0]
  });
}
rows.sort((a, b) => b.score - a.score);
save('links', links);
save('materials', rows);
save('material-seconds', time());
console.log(
  time(),
  rows.length,
  rows.slice(0, 12).map(r => [r.code, r.inV5, r.score.toFixed(3)])
);
