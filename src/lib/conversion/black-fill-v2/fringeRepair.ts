import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { contained, place, sample } from './compositor';
import { poseKey } from './edgeBands';
import { nearestFocus } from './shapeAnalysis';
import type { Grid, Material, Pose, Shape } from './types';

const MAX_REINFORCE_COPIES = 2;

function countPoseKeys(stack: readonly Pose[]) {
  const keyCounts = new Map<string, number>();
  for (let j = 0; j < stack.length; j++) {
    const k = poseKey(stack[j]);
    keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
  }
  return keyCounts;
}

// Opaque but off-colour pixels cannot be repaired from below the entire stack.
// Reinforce the partially transparent, clean lip already covering each seam
// at its own depth (capped at MAX_REINFORCE_COPIES identical poses).
export function fringeCandidates(stack: Pose[], grid: Grid, cells: Uint8Array, white: boolean, threshold: number) {
  const keyCounts = countPoseKeys(stack);
  const hits = new Map<number, number>();
  const c = new Float64Array(4);
  let tested = 0;
  for (let i = 0; i < cells.length && tested < 4096; i++) {
    if (cells[i] !== 4) {
      i = cells.indexOf(4, i + 1);
      if (i < 0) break;
    }
    tested++;
    const x = grid.x + ((i % grid.width) + 0.5) * grid.step;
    const y = grid.y + (Math.floor(i / grid.width) + 0.5) * grid.step;
    for (let j = stack.length - 1; j >= 0; j--) {
      const p = stack[j],
        dx = x - p.x,
        dy = y - p.y;
      sample(p.m, (dx * p.cos + dy * p.sin) / p.sx - p.m.originX - 0.5, (dy * p.cos - dx * p.sin) / p.sy - p.m.originY - 0.5, c);
      if (c[3] <= 1.02) continue;
      const err = white ? 255 - Math.min(c[0], c[1], c[2]) : Math.max(c[0], c[1], c[2]);
      if (err <= threshold && c[3] < 255 && (keyCounts.get(poseKey(p)) ?? 0) < MAX_REINFORCE_COPIES) {
        hits.set(j, (hits.get(j) ?? 0) + 1);
      }
      break;
    }
  }
  return [...hits].sort((a, b) => b[1] - a[1]).map(([index]) => index);
}

export function reinforce(stack: Pose[], indices: number[], room: number) {
  const keyCounts = countPoseKeys(stack);
  const picked: number[] = [];
  for (let i = 0; i < indices.length && picked.length < room; i++) {
    const j = indices[i];
    const src = stack[j];
    if (!src) continue;
    const k = poseKey(src);
    const count = keyCounts.get(k) ?? 0;
    if (count >= MAX_REINFORCE_COPIES) continue;
    keyCounts.set(k, count + 1);
    picked.push(j);
  }
  picked.sort((a, b) => b - a);
  const out = stack.slice();
  for (const j of picked) {
    out.splice(j, 0, { ...stack[j] });
  }
  return out;
}

function findSolidAnchor(m: Material, white: boolean, threshold: number): { x: number; y: number } {
  const whiteChroma = Math.max(8, threshold);
  for (let y = 0; y < m.height; y++) {
    for (let x = 0; x < m.width; x++) {
      const k = (y * m.width + x) * 4;
      if (m.rgba[k + 3] < 245) continue;
      const r = m.rgba[k],
        g = m.rgba[k + 1],
        b = m.rgba[k + 2];
      const lo = Math.min(r, g, b),
        hi = Math.max(r, g, b);
      const ok = white ? 255 - lo <= threshold && hi - lo <= whiteChroma : hi <= threshold && hi - lo <= 8;
      if (ok) return { x: m.originX + x + 0.5, y: m.originY + y + 0.5 };
    }
  }
  return m.core;
}

// Repair topmost opaque (a >= 245) off-color seams that neither underlay nor
// translucent reinforcement can fix: either pull/shrink the offending top layer
// slightly toward its nearest pocket, or cover the seam with a clean top patch.
export function opaqueSeamRepairs(
  stack: Pose[],
  shape: Shape,
  pool: Material[],
  grid: Grid,
  cells: Uint8Array,
  white: boolean,
  threshold: number,
  room: number,
  round: number,
  minScale = ORIGINAL_DECO_MIN_SCALE
): Pose[] | null {
  if (!stack.length) return null;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const whiteChroma = Math.max(8, threshold);
  const hitStats = new Map<number, { count: number; sumX: number; sumY: number }>();
  const c = new Float64Array(4);
  let tested = 0;

  for (let i = 0; i < cells.length && tested < 4096; i++) {
    if (cells[i] !== 4) {
      i = cells.indexOf(4, i + 1);
      if (i < 0) break;
    }
    tested++;
    const x = grid.x + ((i % grid.width) + 0.5) * grid.step;
    const y = grid.y + (Math.floor(i / grid.width) + 0.5) * grid.step;
    for (let j = stack.length - 1; j >= 0; j--) {
      const p = stack[j];
      const dx = x - p.x;
      const dy = y - p.y;
      sample(p.m, (dx * p.cos + dy * p.sin) / p.sx - p.m.originX - 0.5, (dy * p.cos - dx * p.sin) / p.sy - p.m.originY - 0.5, c);
      if (c[3] <= 1.02) continue;
      if (c[3] >= 245) {
        const lo = Math.min(c[0], c[1], c[2]);
        const hi = Math.max(c[0], c[1], c[2]);
        const bad = white ? 255 - lo > threshold || hi - lo > whiteChroma : hi > threshold || hi - lo > 8;
        if (bad) {
          const entry = hitStats.get(j) ?? { count: 0, sumX: 0, sumY: 0 };
          entry.count++;
          entry.sumX += x;
          entry.sumY += y;
          hitStats.set(j, entry);
        }
      }
      break;
    }
  }

  if (!hitStats.size) return null;
  const ranked = [...hitStats.entries()].sort((a, b) => b[1].count - a[1].count);
  const [culpritIdx, stat] = ranked[round % ranked.length];
  const culprit = stack[culpritIdx];
  const cx = stat.sumX / stat.count;
  const cy = stat.sumY / stat.count;
  const focus = nearestFocus({ x: cx, y: cy }, shape);

  // Even rounds: nudge/shrink the opaque culprit slightly toward the nearest pocket.
  if (round % 2 === 0 || room <= 0 || !pool.length) {
    const scales = [0.97, 0.94, 0.9];
    const scale = scales[Math.floor(round / 2) % scales.length];
    const nsx = culprit.sx * scale;
    const nsy = culprit.sy * scale;
    if (Math.min(Math.abs(nsx), Math.abs(nsy)) >= floorScale) {
      const q = place(
        culprit.m,
        {
          x: focus.x + scale * (culprit.x - focus.x),
          y: focus.y + scale * (culprit.y - focus.y)
        },
        nsx,
        nsy,
        (culprit.deg * Math.PI) / 180,
        { x: 0, y: 0 }
      );
      if (contained(q, shape)) {
        const out = stack.slice();
        out[culpritIdx] = q;
        return out;
      }
    }
    const dirX = focus.x - cx;
    const dirY = focus.y - cy;
    const len = Math.hypot(dirX, dirY) || 1;
    const shift = [0.02, 0.04, 0.08][Math.floor(round / 2) % 3];
    const shifted = place(
      culprit.m,
      { x: culprit.x + (dirX / len) * shift, y: culprit.y + (dirY / len) * shift },
      culprit.sx,
      culprit.sy,
      (culprit.deg * Math.PI) / 180,
      { x: 0, y: 0 }
    );
    if (contained(shifted, shape)) {
      const out = stack.slice();
      out[culpritIdx] = shifted;
      return out;
    }
  }

  // Odd rounds: place a clean solid patch strictly above the culprit.
  if (room > 0 && pool.length > 0) {
    const angle = Math.atan2(focus.y - cy, focus.x - cx);
    for (let k = 0; k < Math.min(pool.length, 4); k++) {
      const m = pool[(round + k) % pool.length];
      const anchor = findSolidAnchor(m, white, threshold);
      const s = Math.max(floorScale, Math.min(0.25, floorScale * (1 + 0.5 * (round % 3))));
      let patch = place(m, { x: cx, y: cy }, Math.min(0.3, s * 2.4), s, angle, anchor);
      if (!contained(patch, shape)) patch = place(m, { x: cx, y: cy }, s, s, angle, anchor);
      if (contained(patch, shape)) {
        const out = stack.slice();
        out.splice(culpritIdx + 1, 0, patch);
        return out;
      }
    }
  }

  return null;
}
