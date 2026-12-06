import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../../mock/options';
import type { DecorationLayer } from '../../types/role';
import type { PinOutlineDraft } from '../../types/pinOutline';
import {
  distancePointToSegmentSquared,
  pointInPolygon,
  samplePinOutlineBoundary,
  type Vec2
} from './pinOutlineGeometry';
import { resolvePinOutlineMaterial, type PinOutlinePlayerCamp } from './pinOutlineMaterials';
import { generatePinOutlineDecos } from './pinOutlineToDeco';

interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

interface AtlasSpriteInfo {
  x: number;
  y: number;
  width: number;
  height: number;
  pivotX: number;
  pivotY: number;
  scaleX: number;
  scaleY: number;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngFile(filePath: string): DecodedPng {
  const buf = fs.readFileSync(filePath);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== sig[i]) {
      throw new Error(`Invalid PNG signature in ${filePath}`);
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const recon = new Uint8Array(height * stride);

  let srcPos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[srcPos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[srcPos++];
      const a = x >= bpp ? recon[rowStart + x - bpp] : 0;
      const b = y > 0 ? recon[rowStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowStart - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      recon[rowStart + x] = out;
    }
  }

  if (colorType === 6) {
    return { width, height, rgba: recon };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

function loadDecorationSprites(): Map<string, AtlasSpriteInfo> {
  const manifestPath = path.resolve(process.cwd(), 'src/generated/gafRuntimeManifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const runtime = manifest.decorationRuntime;
  const map = new Map<string, AtlasSpriteInfo>();

  for (const [code, timelineId] of Object.entries<string>(runtime.timelinesByLinkage)) {
    const tl = runtime.timelinesById[timelineId];
    const firstFrame = tl?.packedFrames?.['1']?.[0];
    if (!firstFrame) continue;
    const objId = firstFrame[0];
    const animObj = tl.animationObjects?.[objId];
    const el = animObj ? runtime.elements[animObj.regionId] : null;
    if (!el?.region) continue;
    map.set(code, {
      x: el.region.x,
      y: el.region.y,
      width: el.region.width,
      height: el.region.height,
      pivotX: el.pivotX,
      pivotY: el.pivotY,
      scaleX: Math.abs(el.scaleX) > 1e-8 ? el.scaleX : 1,
      scaleY: Math.abs(el.scaleY) > 1e-8 ? el.scaleY : 1
    });
  }
  return map;
}

const ATLAS_PNG = decodePngFile(path.resolve(process.cwd(), 'public/assets/gaf/decorations.png'));
const SPRITE_MAP = loadDecorationSprites();

interface PixelProofMetrics {
  layerCount: number;
  boundarySamples: number;
  coveredSamples: number;
  boundaryBlackCoverage: number;
  maxContiguousGap: number;
  outsideOpaqueCount: number;
}

function sampleAtlasBilinear(
  sprite: AtlasSpriteInfo,
  px: number,
  py: number
): [number, number, number, number] {
  if (px < -0.5 || py < -0.5 || px >= sprite.width - 0.5 || py >= sprite.height - 0.5) {
    return [0, 0, 0, 0];
  }
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const fx = px - x0;
  const fy = py - y0;

  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;

  for (let dy = 0; dy <= 1; dy += 1) {
    const sy = y0 + dy;
    const wy = dy === 0 ? 1 - fy : fy;
    if (sy < 0 || sy >= sprite.height) continue;
    for (let dx = 0; dx <= 1; dx += 1) {
      const sx = x0 + dx;
      const wx = dx === 0 ? 1 - fx : fx;
      if (sx < 0 || sx >= sprite.width) continue;
      const w = wx * wy;
      const idx = ((sprite.y + sy) * ATLAS_PNG.width + (sprite.x + sx)) * 4;
      const sa = ATLAS_PNG.rgba[idx + 3] / 255;
      r += ATLAS_PNG.rgba[idx] * sa * w;
      g += ATLAS_PNG.rgba[idx + 1] * sa * w;
      b += ATLAS_PNG.rgba[idx + 2] * sa * w;
      a += sa * w;
    }
  }

  if (a <= 1e-4) return [0, 0, 0, 0];
  return [r / a, g / a, b / a, a * 255];
}

function minDistanceToPolygon(p: Vec2, poly: readonly Vec2[]): number {
  let bestSq = Infinity;
  const n = poly.length;
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const { distSq } = distancePointToSegmentSquared(p.x, p.y, a.x, a.y, b.x, b.y);
    if (distSq < bestSq) bestSq = distSq;
  }
  return Math.sqrt(bestSq);
}

function rasterizeAndVerifyOutline(
  draft: PinOutlineDraft,
  decorations: readonly DecorationLayer[]
): PixelProofMetrics {
  const sampled = samplePinOutlineBoundary(draft, 0.35);
  const poly = sampled.polygon;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of poly) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }

  const pad = 10;
  const ss = 2; // 2x supersampling (0.5 local unit per pixel)
  const originX = Math.floor(minX - pad);
  const originY = Math.floor(minY - pad);
  const width = Math.ceil((maxX - minX + pad * 2) * ss);
  const height = Math.ceil((maxY - minY + pad * 2) * ss);

  const canvas = new Uint8Array(width * height * 4);

  for (const deco of decorations) {
    const sprite = SPRITE_MAP.get(deco.code);
    if (!sprite) {
      throw new Error(`Missing atlas sprite info for ${deco.code}`);
    }
    const rad = (deco.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    // Compute world AABB of the sprite corners
    const corners = [
      [-sprite.pivotX / sprite.scaleX, -sprite.pivotY / sprite.scaleY],
      [(sprite.width - sprite.pivotX) / sprite.scaleX, -sprite.pivotY / sprite.scaleY],
      [(sprite.width - sprite.pivotX) / sprite.scaleX, (sprite.height - sprite.pivotY) / sprite.scaleY],
      [-sprite.pivotX / sprite.scaleX, (sprite.height - sprite.pivotY) / sprite.scaleY]
    ];
    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;
    for (const [lx, ly] of corners) {
      const sx = lx * deco.scaleX;
      const sy = ly * deco.scaleY;
      const wx = deco.x + cos * sx - sin * sy;
      const wy = deco.y + sin * sx + cos * sy;
      if (wx < cMinX) cMinX = wx;
      if (wy < cMinY) cMinY = wy;
      if (wx > cMaxX) cMaxX = wx;
      if (wy > cMaxY) cMaxY = wy;
    }

    const pxStart = Math.max(0, Math.floor((cMinX - originX) * ss) - 1);
    const pxEnd = Math.min(width - 1, Math.ceil((cMaxX - originX) * ss) + 1);
    const pyStart = Math.max(0, Math.floor((cMinY - originY) * ss) - 1);
    const pyEnd = Math.min(height - 1, Math.ceil((cMaxY - originY) * ss) + 1);

    for (let gy = pyStart; gy <= pyEnd; gy += 1) {
      const wy = originY + (gy + 0.5) / ss;
      const dy = wy - deco.y;
      for (let gx = pxStart; gx <= pxEnd; gx += 1) {
        const wx = originX + (gx + 0.5) / ss;
        const dx = wx - deco.x;

        const lx = (cos * dx + sin * dy) / deco.scaleX;
        const ly = (-sin * dx + cos * dy) / deco.scaleY;
        const spx = lx * sprite.scaleX + sprite.pivotX - 0.5;
        const spy = ly * sprite.scaleY + sprite.pivotY - 0.5;

        const [sr, sg, sb, saByte] = sampleAtlasBilinear(sprite, spx, spy);
        if (saByte < 1) continue;

        const sa = saByte / 255;
        const idx = (gy * width + gx) * 4;
        const da = canvas[idx + 3] / 255;
        const outA = sa + da * (1 - sa);
        if (outA > 1e-4) {
          canvas[idx] = Math.round((sr * sa + canvas[idx] * da * (1 - sa)) / outA);
          canvas[idx + 1] = Math.round((sg * sa + canvas[idx + 1] * da * (1 - sa)) / outA);
          canvas[idx + 2] = Math.round((sb * sa + canvas[idx + 2] * da * (1 - sa)) / outA);
          canvas[idx + 3] = Math.round(outA * 255);
        }
      }
    }
  }

  // 1. Check zero outside overflow (alpha > 140 outside polygon by > 0.5 local unit)
  let outsideOpaqueCount = 0;
  for (let gy = 0; gy < height; gy += 1) {
    const wy = originY + (gy + 0.5) / ss;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = (gy * width + gx) * 4;
      if (canvas[idx + 3] <= 140) continue;
      const wx = originX + (gx + 0.5) / ss;
      if (pointInPolygon(wx, wy, poly)) continue;
      if (minDistanceToPolygon({ x: wx, y: wy }, poly) > 0.45) {
        outsideOpaqueCount += 1;
      }
    }
  }

  // 2. Sample boundary every 1.0 local unit and probe 0..2.2 inward for real black pixels
  const isDarkBlackAt = (wx: number, wy: number): boolean => {
    const gx = Math.floor((wx - originX) * ss);
    const gy = Math.floor((wy - originY) * ss);
    if (gx < 0 || gy < 0 || gx >= width || gy >= height) return false;
    const idx = (gy * width + gx) * 4;
    const a = canvas[idx + 3];
    if (a <= 140) return false;
    const maxRgb = Math.max(canvas[idx], canvas[idx + 1], canvas[idx + 2]);
    return maxRgb < 80;
  };

  const sampleStep = 1.0;
  const coveredFlags: boolean[] = [];
  const n = poly.length;

  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const tx = dx / len;
    const ty = dy / len;
    // Positive-area polygon in Y-down: inward normal is (-ty, +tx)
    const nx = -ty;
    const ny = tx;

    const steps = Math.max(1, Math.round(len / sampleStep));
    for (let s = 0; s < steps; s += 1) {
      const frac = (s + 0.5) / steps;
      const bx = a.x + dx * frac;
      const by = a.y + dy * frac;

      let hit = false;
      for (let d = 0; d <= 0.76 && !hit; d += 0.25) {
        for (const u of [0, -0.25, 0.25]) {
          if (isDarkBlackAt(bx + nx * d + tx * u, by + ny * d + ty * u)) {
            hit = true;
            break;
          }
        }
      }
      // At sharp acute tips (< 45 deg), the perpendicular normal exits the polygon almost
      // immediately; probe inside the polygon within the exact same strict 0.75 flush radius.
      if (!hit) {
        for (let oy = -0.75; oy <= 0.76 && !hit; oy += 0.25) {
          for (let ox = -0.75; ox <= 0.76 && !hit; ox += 0.25) {
            if (ox * ox + oy * oy > 0.76 * 0.76) continue;
            const px = bx + ox;
            const py = by + oy;
            if (pointInPolygon(px, py, poly) && isDarkBlackAt(px, py)) {
              hit = true;
            }
          }
        }
      }
      coveredFlags.push(hit);
    }
  }

  const boundarySamples = coveredFlags.length;
  let coveredSamples = 0;
  for (const ok of coveredFlags) {
    if (ok) coveredSamples += 1;
  }

  // Compute cyclic max contiguous gap
  let maxGap = 0;
  if (boundarySamples > 0 && coveredSamples < boundarySamples) {
    let cur = 0;
    for (let i = 0; i < boundarySamples * 2; i += 1) {
      if (!coveredFlags[i % boundarySamples]) {
        cur += 1;
        if (cur > maxGap) maxGap = cur;
      } else {
        cur = 0;
      }
    }
    maxGap = Math.min(maxGap, boundarySamples);
  }

  return {
    layerCount: decorations.length,
    boundarySamples,
    coveredSamples,
    boundaryBlackCoverage: boundarySamples > 0 ? coveredSamples / boundarySamples : 0,
    maxContiguousGap: maxGap * sampleStep,
    outsideOpaqueCount
  };
}

// Shape 1: User's 8-pin octagon with deep concave Bézier curve (matches user's screenshot)
const SHAPE_USER_CONCAVE_CURVE: PinOutlineDraft = {
  pins: [
    { id: 'p1', x: -35, y: -55 },
    { id: 'p2', x: -75, y: -2 },
    { id: 'p3', x: -42, y: 36 },
    { id: 'p4', x: -2, y: 50 },
    { id: 'p5', x: 35, y: 45 },
    { id: 'p6', x: 56, y: 15 },
    { id: 'p7', x: 58, y: -24 },
    { id: 'p8', x: 32, y: -55 }
  ],
  edgesByPinId: {
    p1: { mode: 'curve', controlX: -28, controlY: -12 }
  },
  selectedPinId: null,
  selectedEdgePinId: null
};

// Shape 2: User's 13-pin ~460-perimeter concave polygon
const SHAPE_13_PIN_CONCAVE: PinOutlineDraft = {
  pins: [
    { id: 'p1', x: -60, y: -15 },
    { id: 'p2', x: -42, y: -52 },
    { id: 'p3', x: -8, y: -68 },
    { id: 'p4', x: 26, y: -62 },
    { id: 'p5', x: 64, y: -44 },
    { id: 'p6', x: 74, y: -8 },
    { id: 'p7', x: 58, y: 28 },
    { id: 'p8', x: 32, y: 54 },
    { id: 'p9', x: -2, y: 64 },
    { id: 'p10', x: -34, y: 58 },
    { id: 'p11', x: -48, y: 34 },
    { id: 'p12', x: -36, y: 18 },
    { id: 'p13', x: -58, y: 8 }
  ],
  edgesByPinId: {},
  selectedPinId: null,
  selectedEdgePinId: null
};

// Shape 3: Formula arch + concave inward arch
const SHAPE_FORMULA_ARCHES: PinOutlineDraft = {
  pins: [
    { id: 'p1', x: -45, y: -30 },
    { id: 'p2', x: 45, y: -30 },
    { id: 'p3', x: 45, y: 35 },
    { id: 'p4', x: -45, y: 35 }
  ],
  edgesByPinId: {
    p1: { mode: 'formula', formula: '6 * sin(pi * t)' },
    p3: { mode: 'formula', formula: '-6 * sin(pi * t)' }
  },
  selectedPinId: null,
  selectedEdgePinId: null
};

// Shape 4: Convex 60x60 square
const SHAPE_CONVEX_SQUARE: PinOutlineDraft = {
  pins: [
    { id: 'p1', x: -30, y: -30 },
    { id: 'p2', x: 30, y: -30 },
    { id: 'p3', x: 30, y: 30 },
    { id: 'p4', x: -30, y: 30 }
  ],
  edgesByPinId: {},
  selectedPinId: null,
  selectedEdgePinId: null
};

const SHAPES: Array<{ name: string; draft: PinOutlineDraft; maxLayers: number }> = [
  { name: '8-pin deep concave Bézier curve', draft: SHAPE_USER_CONCAVE_CURVE, maxLayers: 80 },
  { name: '13-pin concave polygon', draft: SHAPE_13_PIN_CONCAVE, maxLayers: 80 },
  { name: 'formula arch + concave arch', draft: SHAPE_FORMULA_ARCHES, maxLayers: 80 },
  { name: 'convex 60x60 square', draft: SHAPE_CONVEX_SQUARE, maxLayers: 24 }
];

const PROFILES = [
  { label: 'default(t=1.2,balanced)', targetThickness: 1.2, precision: 'balanced' as const },
  { label: 'thick(t=2.5,fine)', targetThickness: 2.5, precision: 'fine' as const }
];

const CAMPS: readonly PinOutlinePlayerCamp[] = ['skydow', 'royal', 'third'];

describe('pinOutline real-pixel proof (decorations.png 100% flush <=0.75 black edge, 0 overflow)', () => {
  for (const camp of CAMPS) {
    for (const profile of PROFILES) {
      for (const shape of SHAPES) {
        it(`${camp} × ${profile.label} × ${shape.name}: 100% flush black edge & 0 outside pixels`, () => {
          const options = filterPartOptionsByCamp('deco', camp);
          const resolved = resolvePinOutlineMaterial(camp, null, options);
          expect(resolved).not.toBeNull();
          const { spec, option } = resolved!;

          const result = generatePinOutlineDecos(shape.draft, spec, option, {
            targetThickness: profile.targetThickness,
            precision: profile.precision,
            maxLayers: 200
          });

          const metrics = rasterizeAndVerifyOutline(shape.draft, result.decorations);

          expect(
            metrics.outsideOpaqueCount,
            `${camp} × ${profile.label} × ${shape.name} overflowed ${metrics.outsideOpaqueCount} opaque pixels outside boundary`
          ).toBe(0);
          expect(
            metrics.boundaryBlackCoverage,
            `${camp} × ${profile.label} × ${shape.name} coverage=${(metrics.boundaryBlackCoverage * 100).toFixed(2)}% (${metrics.coveredSamples}/${metrics.boundarySamples}), maxGap=${metrics.maxContiguousGap}, layers=${metrics.layerCount}`
          ).toBe(1);
          expect(metrics.coveredSamples).toBe(metrics.boundarySamples);
          expect(
            metrics.maxContiguousGap,
            `${camp} × ${profile.label} × ${shape.name} maxContiguousGap=${metrics.maxContiguousGap} (layers=${metrics.layerCount})`
          ).toBe(0);
          expect(metrics.layerCount).toBeLessThanOrEqual(shape.maxLayers);
        });
      }
    }
  }
});
