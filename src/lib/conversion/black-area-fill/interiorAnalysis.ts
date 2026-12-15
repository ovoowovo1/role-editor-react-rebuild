import type { FillGrid } from './types';

export interface SafeRidgeSeed {
  x: number;
  y: number;
  rSafe: number;
  nx: number;
  ny: number;
}

export function computeSafeInteriorInfo(grid: FillGrid): { seeds: SafeRidgeSeed[]; pcaAngle: number } {
  const { width, height, maskSafe, maskUncovered, originX, originY, step } = grid;
  const total = width * height;
  const INF = 1e6;
  const distToNonSafe = new Float32Array(total);
  const diagStep = step * Math.SQRT2;

  let sumX = 0;
  let sumY = 0;
  let safeCount = 0;
  for (let gy = 0; gy < height; gy += 1) {
    const row = gy * width;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = row + gx;
      if (maskSafe[idx] === 1 && gx > 0 && gx + 1 < width && gy > 0 && gy + 1 < height) {
        distToNonSafe[idx] = INF;
        sumX += gx;
        sumY += gy;
        safeCount += 1;
      } else {
        distToNonSafe[idx] = 0;
      }
    }
  }
  if (safeCount === 0) return { seeds: [], pcaAngle: 0 };

  const meanX = sumX / safeCount;
  const meanY = sumY / safeCount;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      let d = distToNonSafe[idx];
      if (d === 0) continue;
      const dx = gx - meanX;
      const dy = gy - meanY;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
      d = Math.min(d, distToNonSafe[idx - 1] + step);
      d = Math.min(d, distToNonSafe[idx - width] + step);
      d = Math.min(d, distToNonSafe[idx - width - 1] + diagStep);
      d = Math.min(d, distToNonSafe[idx - width + 1] + diagStep);
      distToNonSafe[idx] = d;
    }
  }

  let maxRSafe = 0;
  let maxRIdx = -1;
  for (let gy = height - 2; gy >= 1; gy -= 1) {
    const row = gy * width;
    for (let gx = width - 2; gx >= 1; gx -= 1) {
      const idx = row + gx;
      let d = distToNonSafe[idx];
      if (d === 0) continue;
      d = Math.min(d, distToNonSafe[idx + 1] + step);
      d = Math.min(d, distToNonSafe[idx + width] + step);
      d = Math.min(d, distToNonSafe[idx + width - 1] + diagStep);
      d = Math.min(d, distToNonSafe[idx + width + 1] + diagStep);
      distToNonSafe[idx] = d;
      if (d > maxRSafe) {
        maxRSafe = d;
        maxRIdx = idx;
      }
    }
  }

  if (maxRIdx < 0 || maxRSafe <= 0) return { seeds: [], pcaAngle: 0 };

  const pcaAngle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const minThreshold = Math.max(step * 0.5, maxRSafe * 0.45);
  const ridgeIndices: number[] = [];
  const uncoveredIndices: number[] = [];

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      if (distToNonSafe[idx] >= minThreshold) {
        ridgeIndices.push(idx);
      } else if (maskUncovered[idx] === 1) {
        uncoveredIndices.push(idx);
      }
    }
  }
  if (!ridgeIndices.length || !uncoveredIndices.length) return { seeds: [], pcaAngle };

  // Farthest-point sample up to 4 well-spaced ridge seeds starting at the widest interior point.
  const picked: number[] = [maxRIdx];
  const minDistSq = new Float32Array(ridgeIndices.length);
  minDistSq.fill(Infinity);
  const maxSeeds = 4;

  while (picked.length < maxSeeds && picked.length < ridgeIndices.length) {
    const last = picked[picked.length - 1];
    const lx = last % width;
    const ly = (last / width) | 0;
    let farPos = -1;
    let farScore = -1;
    for (let i = 0; i < ridgeIndices.length; i += 1) {
      const idx = ridgeIndices[i];
      const gx = idx % width;
      const gy = (idx / width) | 0;
      const dSq = (gx - lx) * (gx - lx) + (gy - ly) * (gy - ly);
      if (dSq < minDistSq[i]) minDistSq[i] = dSq;
      if (minDistSq[i] > farScore) {
        farScore = minDistSq[i];
        farPos = i;
      }
    }
    if (farPos < 0 || farScore <= 0) break;
    picked.push(ridgeIndices[farPos]);
  }

  const uncStride = Math.max(1, Math.floor(uncoveredIndices.length / 400));
  const seeds: SafeRidgeSeed[] = [];
  for (const idx of picked) {
    const gx = idx % width;
    const gy = (idx / width) | 0;
    let bestUncDistSq = Infinity;
    let bestUx = gx + 1;
    let bestUy = gy;
    for (let i = 0; i < uncoveredIndices.length; i += uncStride) {
      const uIdx = uncoveredIndices[i];
      const ux = uIdx % width;
      const uy = (uIdx / width) | 0;
      const dSq = (ux - gx) * (ux - gx) + (uy - gy) * (uy - gy);
      if (dSq < bestUncDistSq) {
        bestUncDistSq = dSq;
        bestUx = ux;
        bestUy = uy;
      }
    }
    const vx = bestUx - gx;
    const vy = bestUy - gy;
    const vLen = Math.hypot(vx, vy) || 1;
    seeds.push({
      x: originX + (gx + 0.5) * step,
      y: originY + (gy + 0.5) * step,
      rSafe: Math.max(step, distToNonSafe[idx]),
      nx: vx / vLen,
      ny: vy / vLen
    });
  }

  return { seeds, pcaAngle };
}
