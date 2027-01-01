import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { contained, place, toWorld } from './compositor';
import { boxDistance, poseBounds, type PoseBox as Box } from './poseBounds';
import type { Pose, Shape } from './types';

export function proposeCoalesce(
  stack: readonly Pose[],
  shape: Shape | undefined,
  minScale: number,
  cursor: number,
  hasReport: boolean,
  soleSolidOf: (p: Pose) => number
): Pose[] | null {
  if (!shape || stack.length < 2) return null;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const candidates: number[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > 0.25) continue;
    if (hasReport && soleSolidOf(p) > 600) continue;
    candidates.push(i);
  }
  if (candidates.length < 2) return null;
  if (hasReport) {
    candidates.sort((a, b) => soleSolidOf(stack[a]) - soleSolidOf(stack[b]));
  }

  const seedIdx = candidates[cursor % candidates.length];
  const seed = stack[seedIdx];
  const alongX = Math.abs(seed.sx) * seed.m.width >= Math.abs(seed.sy) * seed.m.height;
  const tx = alongX ? seed.cos : -seed.sin;
  const ty = alongX ? seed.sin : seed.cos;
  const nx = -ty;
  const ny = tx;
  const seedCenter = toWorld(seed, { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 });
  const seedHalfLen = (alongX ? seed.m.width * Math.abs(seed.sx) : seed.m.height * Math.abs(seed.sy)) * 0.5;
  const seedT = seedCenter.x * tx + seedCenter.y * ty;
  const seedN = seedCenter.x * nx + seedCenter.y * ny;

  interface Strip { idx: number; tLo: number; tHi: number; nMid: number; thick: number }
  const group: Strip[] = [{
    idx: seedIdx,
    tLo: seedT - seedHalfLen,
    tHi: seedT + seedHalfLen,
    nMid: seedN,
    thick: Math.abs(alongX ? seed.sy : seed.sx)
  }];

  for (let i = 0; i < stack.length && group.length < 8; i++) {
    if (i === seedIdx) continue;
    const q = stack[i];
    if (q.m !== seed.m) continue;
    if (Math.abs(Math.cos(((q.deg - seed.deg) * Math.PI) / 180)) < 0.94) continue;
    const qAlongX = Math.abs(q.sx) * q.m.width >= Math.abs(q.sy) * q.m.height;
    if (qAlongX !== alongX) continue;
    const c = toWorld(q, { x: q.m.originX + q.m.width / 2, y: q.m.originY + q.m.height / 2 });
    const qN = c.x * nx + c.y * ny;
    if (Math.abs(qN - seedN) > 0.35) continue;
    const qT = c.x * tx + c.y * ty;
    const qHalfLen = (alongX ? q.m.width * Math.abs(q.sx) : q.m.height * Math.abs(q.sy)) * 0.5;
    if (qT - qHalfLen > seedT + seedHalfLen + 2.5 || qT + qHalfLen < seedT - seedHalfLen - 2.5) continue;
    group.push({
      idx: i,
      tLo: qT - qHalfLen,
      tHi: qT + qHalfLen,
      nMid: qN,
      thick: Math.abs(alongX ? q.sy : q.sx)
    });
  }

  if (group.length < 2) return null;
  group.sort((a, b) => a.tLo - b.tLo);
  const seedPos = group.findIndex((s) => s.idx === seedIdx);
  let lo = seedPos;
  let hi = seedPos;
  while (hi + 1 < group.length && hi - lo + 1 < 5 && group[hi + 1].tLo <= group[hi].tHi + 0.6) hi++;
  while (lo > 0 && hi - lo + 1 < 5 && group[lo].tLo <= group[lo - 1].tHi + 0.6) lo--;
  if (hi === lo) return null;

  const spanDim = alongX ? seed.m.width : seed.m.height;
  for (let end = hi; end > lo; end--) {
    const cluster = group.slice(lo, end + 1);
    const minT = Math.min(...cluster.map((s) => s.tLo));
    const maxT = Math.max(...cluster.map((s) => s.tHi));
    const avgN = cluster.reduce((sum, s) => sum + s.nMid, 0) / cluster.length;
    const maxThick = Math.max(floorScale, ...cluster.map((s) => s.thick));
    const neededLenScale = (maxT - minT) / Math.max(1, spanDim);
    const clampedLenScale = Math.min(4.95 * maxThick, Math.max(floorScale, neededLenScale));
    if (clampedLenScale < neededLenScale * 0.92) continue;

    const midT = (minT + maxT) * 0.5;
    const worldCenter = { x: midT * tx + avgN * nx, y: midT * ty + avgN * ny };
    const sx = alongX ? clampedLenScale * Math.sign(seed.sx || 1) : maxThick * Math.sign(seed.sx || 1);
    const sy = alongX ? maxThick * Math.sign(seed.sy || 1) : clampedLenScale * Math.sign(seed.sy || 1);
    const pivot = { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 };
    const host = place(seed.m, worldCenter, sx, sy, (seed.deg * Math.PI) / 180, pivot);
    if (!contained(host, shape)) continue;

    const dropSet = new Set<number>(cluster.map((s) => s.idx));
    const insertAt = Math.min(...cluster.map((s) => s.idx));
    const out: Pose[] = [];
    for (let i = 0; i < stack.length; i++) {
      if (i === insertAt) out.push(host);
      if (!dropSet.has(i)) out.push(stack[i]);
    }
    if (out.length < stack.length) return out;
  }
  return null;
}

export function proposeAbsorbMerge(
  stack: readonly Pose[],
  shape: Shape | undefined,
  minScale: number,
  cursor: number,
  hasReport: boolean,
  soleSolidOf: (p: Pose) => number
): Pose[] | null {
  if (!shape || stack.length < 2) return null;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const boxes = stack.map(poseBounds);

  let order: number[];
  if (hasReport) {
    order = stack
      .map((_, i) => i)
      .filter((i) => soleSolidOf(stack[i]) <= 1200)
      .sort((a, b) => soleSolidOf(stack[a]) - soleSolidOf(stack[b]) || boxes[a].area - boxes[b].area);
    if (!order.length) order = stack.map((_, i) => i).sort((a, b) => boxes[a].area - boxes[b].area);
  } else {
    order = stack.map((_, i) => i).sort((a, b) => boxes[a].area - boxes[b].area);
  }

  const victimIdx = order[cursor % order.length];
  const victim = stack[victimIdx];
  const vBox = boxes[victimIdx];

  const neighbors: number[] = [];
  for (let i = 0; i < stack.length; i++) {
    if (i === victimIdx) continue;
    if (boxDistance(vBox, boxes[i]) < 0.15) neighbors.push(i);
  }
  if (!neighbors.length) return null;

  neighbors.sort((a, b) => {
    const pa = stack[a], pb = stack[b];
    const sameA = pa.m === victim.m ? 1 : 0;
    const sameB = pb.m === victim.m ? 1 : 0;
    if (sameA !== sameB) return sameB - sameA;
    const alignA = Math.abs(Math.cos(((pa.deg - victim.deg) * Math.PI) / 180));
    const alignB = Math.abs(Math.cos(((pb.deg - victim.deg) * Math.PI) / 180));
    return alignB - alignA || boxes[b].area - boxes[a].area;
  });

  const growFactors = [1.08, 1.2, 1.38, 1.65];
  const mode = Math.floor(cursor / 4) % 3;
  const factor = growFactors[cursor % growFactors.length];
  const shiftFrac = (cursor % 2) ? 0.25 : 0.5;

  // 2-neighbor dual-grow: expand both closest neighbors slightly while removing victimIdx.
  if (cursor % 3 === 2 && neighbors.length >= 2) {
    const h0Idx = neighbors[0];
    const h1Idx = neighbors[1];
    const makeExpanded = (host: Pose, hBox: Box): Pose | null => {
      const nsx = host.sx * 1.14;
      const nsy = host.sy * 1.14;
      if (Math.min(Math.abs(nsx), Math.abs(nsy)) < floorScale) return null;
      if (Math.abs(nsx) > Math.abs(nsy) * 5 || Math.abs(nsy) > Math.abs(nsx) * 5) return null;
      const dx = (vBox.cx - hBox.cx) * 0.25;
      const dy = (vBox.cy - hBox.cy) * 0.25;
      const spriteCenter = { x: host.m.originX + host.m.width / 2, y: host.m.originY + host.m.height / 2 };
      const next = place(host.m, { x: hBox.cx + dx, y: hBox.cy + dy }, nsx, nsy, (host.deg * Math.PI) / 180, spriteCenter);
      return contained(next, shape) ? next : null;
    };
    const next0 = makeExpanded(stack[h0Idx], boxes[h0Idx]);
    const next1 = makeExpanded(stack[h1Idx], boxes[h1Idx]);
    if (next0 && next1) {
      const out = stack.slice();
      out[h0Idx] = next0;
      out[h1Idx] = next1;
      out.splice(victimIdx, 1);
      return out;
    }
  }

  for (const hostIdx of neighbors.slice(0, 4)) {
    const host = stack[hostIdx];
    const hBox = boxes[hostIdx];
    const nsx = host.sx * (mode === 1 ? 1 : factor);
    const nsy = host.sy * (mode === 0 ? 1 : factor);
    if (Math.min(Math.abs(nsx), Math.abs(nsy)) < floorScale) continue;
    if (Math.abs(nsx) > Math.abs(nsy) * 5 || Math.abs(nsy) > Math.abs(nsx) * 5) continue;
    const dx = (vBox.cx - hBox.cx) * shiftFrac;
    const dy = (vBox.cy - hBox.cy) * shiftFrac;
    const spriteCenter = { x: host.m.originX + host.m.width / 2, y: host.m.originY + host.m.height / 2 };
    const nextHost = place(
      host.m,
      { x: hBox.cx + dx, y: hBox.cy + dy },
      nsx,
      nsy,
      (host.deg * Math.PI) / 180,
      spriteCenter
    );
    if (!contained(nextHost, shape)) continue;
    const out = stack.slice();
    out[hostIdx] = nextHost;
    out.splice(victimIdx, 1);
    return out;
  }

  return null;
}

