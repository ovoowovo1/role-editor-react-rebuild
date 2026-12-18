import fs from 'node:fs';
import zlib from 'node:zlib';
import { rasterizeOptionToRgba, type DecodedAtlasRgba } from '../lib/conversion/decorationRaster';
import { pointInPolygon, samplePinOutlineBoundary } from '../lib/conversion/pinOutlineGeometry';
import type { BlackAreaFillDraft } from '../types/blackAreaFill';
import type { DecorationLayer, PartOption } from '../types/role';

export function decodePngFile(filePath: string): DecodedAtlasRgba {
  const buf = fs.readFileSync(filePath);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(offset + 8);
      height = buf.readUInt32BE(offset + 12);
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const v = raw[rowStart + x];
      const a = x >= 4 ? rgba[dstStart + x - 4] : 0;
      const b = y > 0 ? rgba[dstStart - stride + x] : 0;
      const c = x >= 4 && y > 0 ? rgba[dstStart - stride + x - 4] : 0;
      const pred = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth(a, b, c) : 0;
      rgba[dstStart + x] = (v + pred) & 255;
    }
  }

  return { width, height, rgba };
}

/**
 * Independent WebGL-equivalent bilinear-filtered compositor audit:
 * composites every output decoration bottom-to-top using 2x2 bilinear sampling
 * on native frame-1 RGBA rasters and verifies 0 visible pixels outside the exact
 * continuous blue polygon and 0 colored chroma leaks inside the black target area.
 */
export function auditBilinearWebglComposite(
  decorations: readonly DecorationLayer[],
  options: readonly PartOption[],
  atlas: DecodedAtlasRgba,
  draft: BlackAreaFillDraft,
  blackThreshold: number,
  step = 0.75
) {
  const targetPoly = samplePinOutlineBoundary(draft.target, 0.5).polygon;
  const dumpPoly = samplePinOutlineBoundary(draft.dump, 0.5).polygon;


  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of targetPoly) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const pad = 10;
  const originX = minX - pad;
  const originY = minY - pad;
  const width = Math.ceil((maxX - minX + pad * 2) / step);
  const height = Math.ceil((maxY - minY + pad * 2) / step);
  const out = renderDecorations(decorations,options,atlas,originX,originY,width,height,step);
  return measureBlack(out, targetPoly, dumpPoly, originX, originY, width, height, step, blackThreshold);
}

export function renderDecorations(decorations: readonly DecorationLayer[], options: readonly PartOption[],
  atlas: DecodedAtlasRgba, originX:number, originY:number, width:number, height:number, step:number) {
  const optById = new Map(options.map((o) => [o.id, o]));
  const rasters = new Map<string, ReturnType<typeof rasterizeOptionToRgba>>();
  const out = new Uint8Array(width * height * 4);

  // Bottom-to-top painter order (`decorations[length - 1]` -> `decorations[0]`)
  for (let i = decorations.length - 1; i >= 0; i -= 1) {
    const deco = decorations[i];
    if(!deco.visible || deco.opacity<=0)continue;
    const opt = optById.get(deco.assetId);
    if (!opt) throw Error('Unknown asset: ' + deco.code);
    let raster = rasters.get(opt.id);
    if (raster === undefined) {
      raster = rasterizeOptionToRgba(opt, atlas);
      rasters.set(opt.id, raster);
    }
    if (!raster) throw Error('Missing raster: ' + deco.code);

    const rad = (deco.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const a = cos * deco.scaleX;
    const b = sin * deco.scaleX;
    const c = -sin * deco.scaleY;
    const d = cos * deco.scaleY;
    const det = a * d - b * c;
    if (Math.abs(det) <= 1e-12) continue;
    const invDet = 1 / det;

    const lx0 = raster.originX - 1;
    const ly0 = raster.originY - 1;
    const lx1 = raster.originX + raster.width + 1;
    const ly1 = raster.originY + raster.height + 1;
    const xs = [
      a * lx0 + c * ly0 + deco.x,
      a * lx1 + c * ly0 + deco.x,
      a * lx0 + c * ly1 + deco.x,
      a * lx1 + c * ly1 + deco.x
    ];
    const ys = [
      b * lx0 + d * ly0 + deco.y,
      b * lx1 + d * ly0 + deco.y,
      b * lx0 + d * ly1 + deco.y,
      b * lx1 + d * ly1 + deco.y
    ];

    const gx0 = Math.max(0, Math.floor((Math.min(...xs) - originX) / step));
    const gx1 = Math.min(width - 1, Math.ceil((Math.max(...xs) - originX) / step));
    const gy0 = Math.max(0, Math.floor((Math.min(...ys) - originY) / step));
    const gy1 = Math.min(height - 1, Math.ceil((Math.max(...ys) - originY) / step));

    const rw = raster.width;
    const rh = raster.height;
    const rgba = raster.rgba;

    const sampleChannel = (px: number, py: number, ch: number): number => {
      if (px < 0 || px >= rw || py < 0 || py >= rh) return 0;
      const k=(py*rw+px)*4;
      return ch===3 ? rgba[k+3] : rgba[k+ch]*rgba[k+3]/255;
    };

    for (let gy = gy0; gy <= gy1; gy += 1) {
      const wy = originY + (gy + 0.5) * step;
      const dy = wy - deco.y;
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const wx = originX + (gx + 0.5) * step;
        const dx = wx - deco.x;
        const lx = (d * dx - c * dy) * invDet - raster.originX - 0.5;
        const ly = (-b * dx + a * dy) * invDet - raster.originY - 0.5;
        if (lx < -1 || lx >= rw || ly < -1 || ly >= rh) continue;

        const x0 = Math.floor(lx);
        const y0 = Math.floor(ly);
        const fx = lx - x0;
        const fy = ly - y0;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const srcA = deco.opacity *
          (sampleChannel(x0, y0, 3) * w00 +
            sampleChannel(x0 + 1, y0, 3) * w10 +
            sampleChannel(x0, y0 + 1, 3) * w01 +
            sampleChannel(x0 + 1, y0 + 1, 3) * w11) / 255;
        if (srcA <= 0.004) continue;

        const srcR =
          sampleChannel(x0, y0, 0) * w00 +
          sampleChannel(x0 + 1, y0, 0) * w10 +
          sampleChannel(x0, y0 + 1, 0) * w01 +
          sampleChannel(x0 + 1, y0 + 1, 0) * w11;
        const srcG =
          sampleChannel(x0, y0, 1) * w00 +
          sampleChannel(x0 + 1, y0, 1) * w10 +
          sampleChannel(x0, y0 + 1, 1) * w01 +
          sampleChannel(x0 + 1, y0 + 1, 1) * w11;
        const srcB =
          sampleChannel(x0, y0, 2) * w00 +
          sampleChannel(x0 + 1, y0, 2) * w10 +
          sampleChannel(x0, y0 + 1, 2) * w01 +
          sampleChannel(x0 + 1, y0 + 1, 2) * w11;

        const dstIdx = (gy * width + gx) * 4;
        const dstA = out[dstIdx + 3] / 255;
        const outA = srcA + dstA * (1 - srcA);
        if (outA <= 0) continue;
        const invOutA = 1 / outA;
        out[dstIdx] = Math.round((srcR * deco.opacity + out[dstIdx] * dstA * (1 - srcA)) * invOutA);
        out[dstIdx + 1] = Math.round((srcG * deco.opacity + out[dstIdx + 1] * dstA * (1 - srcA)) * invOutA);
        out[dstIdx + 2] = Math.round((srcB * deco.opacity + out[dstIdx + 2] * dstA * (1 - srcA)) * invOutA);
        out[dstIdx + 3] = Math.round(outA * 255);
      }
    }
  }

  return out;
}

function measureBlack(out: Uint8Array, targetPoly: readonly {x:number;y:number}[], dumpPoly: readonly {x:number;y:number}[],
  originX:number, originY:number, width:number, height:number, step:number, blackThreshold:number) {
  let outsideVisiblePixels = 0;
  let targetSamples = 0, solidSamples = 0;
  let insideColorLeakPixels = 0;
  for (let gy = 0; gy < height; gy += 1) {
    const wy = originY + (gy + 0.5) * step;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = (gy * width + gx) * 4;
      const a = out[idx + 3];
      const wx = originX + (gx + 0.5) * step;
      if (!pointInPolygon(wx, wy, targetPoly)) {
        if (a >= 8) outsideVisiblePixels += 1;
      } else if (!pointInPolygon(wx, wy, dumpPoly)) {
        targetSamples++;
        if (a >= 245) solidSamples++;
        if (a < 100) continue;
        const r = out[idx];
        const g = out[idx + 1];
        const b = out[idx + 2];
        const maxRgb = Math.max(r, g, b);
        const minRgb = Math.min(r, g, b);
        if (maxRgb > blackThreshold + 16 || maxRgb - minRgb > 18) {
          insideColorLeakPixels += 1;
        }
      }
    }
  }

  return { outsideVisiblePixels, insideColorLeakPixels, targetSamples, coverage: solidSamples / targetSamples };
}
