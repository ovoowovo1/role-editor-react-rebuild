// Exact discrete patch search, always commit with a full editor validation.

import { composite, contained, footprint, place, toWorld } from './compositor';
import { slideAlongEdge } from './edgeContact';
import { randomSource } from './layoutGenerator';
import { paint } from './layoutOptimizer';
import { isColorLeak, isExposed, isSolidBlack, visibleFlags } from './qualityValidator';
import { rimGaps, rimPoses } from './rimSearch';
import type { BlackFillV2Result, Checkpoint, Grid, Material, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

export async function patchFit(
  start: Pose[],
  fine: Shape,
  threshold: number,
  tick: Checkpoint,
  current: () => BlackFillV2Result,
  inspect: (trial: Pose[]) => Promise<unknown>,
  seed: number,
  rounds = 1,
  attempts = 80
) {
  const rng = randomSource(seed);
  const shape = fine,
    g = fine.grid,
    contrast = fine.contrast;
  const floor = current();
  let stack = start.slice();
  for (let round = 0; round < rounds; round++) {
    // Batch only the layers being edited. Foreground and background always
    // include every other layer, including occluders in other batches.
    for (let first = 0; first < stack.length; first += 32) {
      const pause = tick('patch');
      if (pause) await pause;
      for (let j = first; j < Math.min(stack.length, first + 32); j++) {
        const best = current();
        const index = round % 2 ? j : stack.length - 1 - j;
        const p = stack[index],
          c = toWorld(p, p.m.core);
        const hull = p.m.hull;
        let extent = 0,
          minX = Infinity,
          maxX = -Infinity,
          minY = Infinity,
          maxY = -Infinity;
        for (let hi = 0; hi < hull.length; hi++) {
          const q = toWorld(p, hull[hi]);
          const dist = Math.hypot(q.x - c.x, q.y - c.y);
          if (dist > extent) extent = dist;
          if (q.x < minX) minX = q.x;
          if (q.x > maxX) maxX = q.x;
          if (q.y < minY) minY = q.y;
          if (q.y > maxY) maxY = q.y;
        }
        const pad = extent * 0.23 + g.step;
        const xl = Math.max(0, Math.floor((minX - pad - g.x) / g.step));
        const yl = Math.max(0, Math.floor((minY - pad - g.y) / g.step));
        const w = Math.min(g.width - xl, Math.ceil((maxX + pad - g.x) / g.step) - xl);
        const h = Math.min(g.height - yl, Math.ceil((maxY + pad - g.y) / g.step) - yl);
        if (w <= 0 || h <= 0 || w * h > 1_000_000) continue;
        const zone = new Uint8Array(w * h),
          bg = new Float32Array(w * h);
        for (let y = 0; y < h; y++) {
          const k = (y + yl) * g.width + xl;
          zone.set(g.zone.subarray(k, k + w), y * w);
          if (contrast) bg.set(contrast.subarray(k, k + w), y * w);
        }
        const sub = { ...g, x: g.x + xl * g.step, y: g.y + yl * g.step, width: w, height: h, zone };
        const wasm = getBlackFillWasmSync();
        const belowStack = stack.slice(0, index);
        const above = stack.slice(index + 1);
        const below = wasm
          ? (() => {
              const d = new Uint8Array(w * h * 4);
              wasm.composite(belowStack, sub, d);
              return d;
            })()
          : composite(belowStack, sub);
        // A fully opaque foreground makes any change to the lower pixel immaterial.
        const fixed = wasm
          ? (() => {
              const d = new Uint8Array(w * h * 4);
              wasm.composite(above, sub, d);
              return d;
            })()
          : composite(above, sub);
        const mask = new Float32Array(w * h * 4);
        for (let i = 0; i < w * h; i++) if (fixed[i * 4 + 3] === 255) mask[4 * i + 3] = 1;
        const buffer = below.slice();
        // Bound the sparse replay buffer even on heavily overlapping layouts.
        let remaining = 5_000_000;
        const over: Float64Array[] = [];
        for (const a of above) {
          const data: number[] = [];
          footprint(a, sub, (i, v) => {
            if (zone[i] === 1 && mask[4 * i + 3] !== 1) {
              remaining -= 5;
              if (remaining >= 0) data.push(i, ...v);
            }
          });
          if (remaining < 0) break;
          over.push(new Float64Array(data));
        }
        if (remaining < 0) continue;
        function blend(i: number, r: number, b: number, t: number, alpha: number) {
          const k = 4 * i,
            a = alpha / 255,
            back = (buffer[k + 3] / 255) * (1 - a),
            out = a + back;
          buffer[k] = Math.round((r * a + buffer[k] * back) / out);
          buffer[k + 1] = Math.round((b * a + buffer[k + 1] * back) / out);
          buffer[k + 2] = Math.round((t * a + buffer[k + 2] * back) / out);
          buffer[k + 3] = Math.round(out * 255);
        }
        function score(q: Pose, locate = false) {
          buffer.set(below);
          footprint(
            q,
            sub,
            (i, v) => {
              if (zone[i] === 1) blend(i, v[0], v[1], v[2], v[3]);
            },
            mask
          );
          for (const a of over) for (let k = 0; k < a.length; k += 5) blend(a[k], a[k + 1], a[k + 2], a[k + 3], a[k + 4]);
          let cov = 0,
            leak = 0,
            loss = 0,
            count = 0,
            visible = 0,
            dx = 0,
            dy = 0;
          for (let i = 0; i < w * h; i++) {
            if (zone[i] !== 1 || mask[4 * i + 3] === 1) continue;
            const k = i * 4,
              a = buffer[k + 3];
            if (isSolidBlack(buffer[k], buffer[k + 1], buffer[k + 2], a, threshold)) cov++;
            if (isColorLeak(buffer[k], buffer[k + 1], buffer[k + 2], a, threshold)) leak++;
            const e = bg[i] * (1 - a / 255);
            loss += e ** 2;
            const offset = 4 * ((yl + Math.floor(i / w)) * g.width + xl + (i % w));
            const flags = visibleFlags(buffer[k], buffer[k + 1], buffer[k + 2], a, threshold, shape.backdropRgba, offset);
            if (flags) {
              visible++;
              if (locate) {
                dx += sub.x + ((i % w) + 0.5) * g.step - c.x;
                dy += sub.y + (Math.floor(i / w) + 0.5) * g.step - c.y;
              }
            }
            if (isExposed(flags)) count++;
          }
          return { cov, leak, loss, count, visible, dx, dy };
        }
        const before = score(p, true),
          choices = [];
        const angle = Math.atan2(before.dy, before.dx);
        const ux = Math.cos(angle),
          uy = Math.sin(angle);
        for (let i = 0; i < attempts; i++) {
          if (i % 8 === 0) {
            const pause = tick('patch', 8);
            if (pause) await pause;
          }
          const f = 0.0005 + 0.042 * rng() ** 3,
            dx = (rng() - 0.5) * f * extent,
            dy = (rng() - 0.5) * f * extent;
          // Probe both sides of the visible defect: translate black into it,
          // or move a colored core behind the next stroke.
          const shift = g.step * [0.25, -0.25, 0.5, -0.5, 1, -1][i % 6];
          const stretch = 1 + Math.abs(shift) / Math.max(extent, g.step);
          const q =
            before.visible && i < 12
              ? place(p.m, { x: c.x + ux * shift, y: c.y + uy * shift }, p.sx * (i >= 6 ? stretch : 1), p.sy * (i >= 6 ? stretch : 1), (p.deg * Math.PI) / 180)
              : place(
                  p.m,
                  { x: c.x + dx, y: c.y + dy },
                  p.sx * (1 + f * (rng() * 2 - 1)),
                  p.sy * (1 + f * (rng() * 2 - 1)),
                  (p.deg * Math.PI) / 180 + f * (rng() * 2 - 1)
                );
          if (!contained(q, shape)) continue;
          if (
            q.m.hull.some(local => {
              const pt = toWorld(q, local);
              return pt.x < sub.x || pt.y < sub.y || pt.x > sub.x + w * g.step || pt.y > sub.y + h * g.step;
            })
          )
            continue;
          const v = score(q);
          if (
            v.cov < before.cov ||
            v.visible > before.visible ||
            (v.cov === before.cov && v.visible === before.visible && v.count >= before.count) ||
            v.leak > before.leak + floor.leakSamples - best.leakSamples ||
            v.count > before.count + floor.exposedSamples - best.exposedSamples ||
            v.loss > before.loss + (floor.backgroundLoss - best.backgroundLoss) * g.total + 1e-7
          )
            continue;
          choices.push({
            q,
            gain: v.cov - before.cov + 4 * (before.visible - v.visible) + 2 * (before.count - v.count)
          });
        }
        for (const { q } of choices.sort((a, b) => b.gain - a.gain).slice(0, 3)) {
          const trial = stack.slice();
          trial[index] = q;
          const prev = best;
          await inspect(trial);
          if (current() !== prev) {
            stack = trial;
            break;
          }
        }
      }
    }
  }
  return stack;
}

/** Stage C: Jointly adjust 2-3 neighboring layers around remaining visible defects. */
export async function repairJointNeighbors(
  start: Pose[],
  fine: Shape,
  threshold: number,
  tick: Checkpoint,
  current: () => BlackFillV2Result,
  inspect: (trial: Pose[]) => Promise<unknown>,
  seed: number
) {
  const g = fine.grid;
  const full = composite(start, g);
  const defects: { x: number; y: number }[] = [];
  for (let i = 0; i < g.zone.length; i++) {
    if (g.zone[i] !== 1) continue;
    const k = i * 4;
    if (visibleFlags(full[k], full[k + 1], full[k + 2], full[k + 3], threshold, fine.backdropRgba, k)) {
      defects.push({ x: g.x + ((i % g.width) + 0.5) * g.step, y: g.y + (Math.floor(i / g.width) + 0.5) * g.step });
    }
  }
  if (!defects.length) return start;
  const rng = randomSource(seed + 919);
  let stack = start.slice();
  const sampleCenters = defects.length <= 4 ? defects : [defects[0], defects[Math.floor(defects.length / 2)], defects[defects.length - 1]];
  for (const target of sampleCenters) {
    const pause = tick('patch');
    if (pause) await pause;
    const ranked = stack
      .map((p, idx) => {
        const corners = p.m.hull.map(q => toWorld(p, q));
        const minX = Math.min(...corners.map(q => q.x)),
          maxX = Math.max(...corners.map(q => q.x));
        const minY = Math.min(...corners.map(q => q.y)),
          maxY = Math.max(...corners.map(q => q.y));
        const dx = Math.max(minX - target.x, 0, target.x - maxX),
          dy = Math.max(minY - target.y, 0, target.y - maxY);
        return { idx, dist: Math.hypot(dx, dy) };
      })
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 3)
      .map(x => x.idx);
    if (ranked.length < 2) continue;
    const [aIdx, bIdx] = ranked;
    const pa = stack[aIdx],
      pb = stack[bIdx];
    const ca = toWorld(pa, pa.m.core),
      cb = toWorld(pb, pb.m.core);
    const da = Math.atan2(target.y - ca.y, target.x - ca.x),
      db = Math.atan2(target.y - cb.y, target.x - cb.x);
    for (let t = 0; t < 18; t++) {
      const stepA = g.step * (0.4 + 1.4 * rng()),
        stepB = g.step * (0.4 + 1.4 * rng());
      const scaleA = 1 + 0.035 * rng(),
        scaleB = 1 + 0.035 * rng();
      const angA = (pa.deg * Math.PI) / 180 + (rng() - 0.5) * 0.08,
        angB = (pb.deg * Math.PI) / 180 + (rng() - 0.5) * 0.08;
      const qa = place(pa.m, { x: ca.x + Math.cos(da) * stepA, y: ca.y + Math.sin(da) * stepA }, pa.sx * scaleA, pa.sy * scaleA, angA);
      const qb = place(pb.m, { x: cb.x + Math.cos(db) * stepB, y: cb.y + Math.sin(db) * stepB }, pb.sx * scaleB, pb.sy * scaleB, angB);
      if (!contained(qa, fine) || !contained(qb, fine)) continue;
      const trial = stack.slice();
      trial[aIdx] = qa;
      trial[bIdx] = qb;
      const prev = current();
      await inspect(trial);
      if (current() !== prev) {
        stack = trial;
        break;
      }
      const pause2 = tick('patch', 1);
      if (pause2) await pause2;
    }
  }
  return stack;
}

export function buildTopBuffer(base: readonly Pose[], g: Grid): Float32Array {
  const top = new Float32Array(g.zone.length * 4);
  for (const p of base) paint(top, p, g, false);
  return top;
}

function collectTargetGaps(base: Pose[], top: Float32Array, shape: Shape, threshold: number) {
  const gaps = rimGaps(base, shape, threshold);
  if (shape.backdropRgba) {
    const g = shape.grid;
    const hot: typeof gaps = [];
    for (const { point: p, angle } of shape.outline) {
      let vis = 0;
      for (let i = 0; i < 5; i++) {
        const d = (shape.extent * (i + 0.5)) / 208;
        const x = Math.floor((p.x - d * Math.sin(angle) - g.x) / g.step);
        const y = Math.floor((p.y + d * Math.cos(angle) - g.y) / g.step);
        if (x < 0 || y < 0 || x >= g.width || y >= g.height) continue;
        const j = x + g.width * y;
        if (g.zone[j] !== 1) continue;
        const k = j * 4,
          a = top[k + 3];
        const r = a > 1e-6 ? Math.round(top[k] / a) : 0,
          gr = a > 1e-6 ? Math.round(top[k + 1] / a) : 0,
          b = a > 1e-6 ? Math.round(top[k + 2] / a) : 0;
        if (visibleFlags(r, gr, b, Math.round(a * 255), threshold, shape.backdropRgba, k)) vis++;
      }
      if (vis > 0) hot.push({ x: p.x, y: p.y, angle, span: shape.extent / 24, priority: 50 + vis * 25 });
    }
    if (hot.length) return [...hot.sort((a, b) => b.priority - a.priority).slice(0, 12), ...gaps].slice(0, 24);
  }
  return gaps.slice(0, 24);
}

export function scoreSingleCandidate(q: Pose, under: boolean, top: Float32Array, shape: Shape, threshold: number): number {
  const g = shape.grid,
    bg = shape.backdropRgba;
  let score = 0,
    penalty = 0;
  footprint(q, g, (i, c) => {
    if (penalty < -240 || g.zone[i] !== 1) return;
    const k = i * 4,
      topA = top[k + 3];
    if (under && topA >= 0.996) return;
    const br = topA > 1e-6 ? Math.round(top[k] / topA) : 0;
    const bgc = topA > 1e-6 ? Math.round(top[k + 1] / topA) : 0;
    const bb = topA > 1e-6 ? Math.round(top[k + 2] / topA) : 0;
    const ba = Math.round(topA * 255);
    let outA: number, r: number, gr: number, b: number;
    if (under) {
      const s = (1 - topA) * (c[3] / 255);
      outA = topA + s;
      if (outA <= 1e-6) return;
      r = Math.round((top[k] + s * c[0]) / outA);
      gr = Math.round((top[k + 1] + s * c[1]) / outA);
      b = Math.round((top[k + 2] + s * c[2]) / outA);
    } else {
      const qa = c[3] / 255,
        keep = 1 - qa;
      outA = qa + topA * keep;
      if (outA <= 1e-6) return;
      r = Math.round((qa * c[0] + top[k] * keep) / outA);
      gr = Math.round((qa * c[1] + top[k + 1] * keep) / outA);
      b = Math.round((qa * c[2] + top[k + 2] * keep) / outA);
    }
    const aByte = Math.round(outA * 255);
    const beforeLeak = isColorLeak(br, bgc, bb, ba, threshold);
    const afterLeak = isColorLeak(r, gr, b, aByte, threshold);
    if (afterLeak && !beforeLeak) {
      penalty -= 60;
      score -= 60;
      return;
    }
    const beforeBlack = isSolidBlack(br, bgc, bb, ba, threshold);
    const afterBlack = isSolidBlack(r, gr, b, aByte, threshold);
    const beforeVis = visibleFlags(br, bgc, bb, ba, threshold, bg, k);
    const afterVis = visibleFlags(r, gr, b, aByte, threshold, bg, k);
    if (afterVis && !beforeVis) {
      penalty -= 30;
      score -= 30;
      return;
    }
    if (beforeBlack && !afterBlack) {
      score -= 20;
      return;
    }
    if (!beforeBlack && afterBlack) score += 1;
    if (beforeVis && !afterVis) score += 5;
  });
  return penalty < -240 ? -Infinity : score;
}

function screenCandidates(top: Float32Array, candidates: readonly Pose[], shape: Shape, threshold: number): { pose: Pose; under: boolean; score: number }[] {
  const ranked: { pose: Pose; under: boolean; score: number }[] = [];
  for (const q of candidates) {
    const sUnder = scoreSingleCandidate(q, true, top, shape, threshold);
    if (sUnder > 2) ranked.push({ pose: q, under: true, score: sUnder });
    if (q.m.colorArea === 0) {
      const sOver = scoreSingleCandidate(q, false, top, shape, threshold);
      if (sOver > 2) ranked.push({ pose: q, under: false, score: sOver });
    }
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, 3);
}

/** V5.5: Anchor material colored core inside existing opaque black frontier and shoot
 * the protruding black lobe outward into uncovered prongs / exposed perimeter lines. */
function frontierFingerPoses(top: Float32Array, shape: Shape, pool: readonly Material[], threshold: number, seed: number, maxCount = 260): Pose[] {
  const g = shape.grid,
    bg = shape.backdropRgba,
    w = g.width,
    h = g.height;
  const hotAnchors: { x: number; y: number; dx: number; dy: number }[] = [];
  const coldAnchors: { x: number; y: number; dx: number; dy: number }[] = [];
  const dirs: [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1]
  ];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (g.zone[i] !== 1 || top[i * 4 + 3] < 0.996) continue;
      let dx = 0,
        dy = 0,
        hot = false,
        open = false;
      for (const [ox, oy] of dirs) {
        const n = (y + oy) * w + (x + ox);
        if (g.zone[n] !== 1) continue;
        const k = n * 4,
          na = top[k + 3];
        let isVis = false;
        if (bg) {
          const nr = na > 1e-6 ? Math.round(top[k] / na) : 0;
          const ng = na > 1e-6 ? Math.round(top[k + 1] / na) : 0;
          const nb = na > 1e-6 ? Math.round(top[k + 2] / na) : 0;
          isVis = visibleFlags(nr, ng, nb, Math.round(na * 255), threshold, bg, k) !== 0;
        }
        if (na < 0.96 || isVis) {
          dx += ox;
          dy += oy;
          open = true;
          if (isVis) hot = true;
        }
      }
      if (!open) continue;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      const entry = { x: g.x + (x + 0.5) * g.step, y: g.y + (y + 0.5) * g.step, dx: dx / len, dy: dy / len };
      if (hot) hotAnchors.push(entry);
      else coldAnchors.push(entry);
    }
  }
  const picked: { x: number; y: number; dx: number; dy: number }[] = [];
  const minSep = Math.max(g.step * 3, shape.extent * 0.035);
  const addFrom = (list: typeof hotAnchors) => {
    for (const pt of list) {
      if (picked.length >= 40) return;
      if (picked.every(a => Math.hypot(a.x - pt.x, a.y - pt.y) >= minSep)) picked.push(pt);
    }
  };
  addFrom(hotAnchors);
  addFrom(coldAnchors);
  if (!picked.length) return [];
  const rng = randomSource(seed),
    poses: Pose[] = [];
  const aspects = [0.62, 1, 1.65];
  for (let k = 0; k < maxCount; k++) {
    const a = picked[k % picked.length];
    const m = pool[Math.floor(rng() * pool.length)];
    const aspect = aspects[Math.floor(rng() * aspects.length)];
    const flip = rng() < 0.5 ? -1 : 1;
    const inward = g.step * (0.5 + 2.5 * rng());
    const anchor = { x: a.x - a.dx * inward, y: a.y - a.dy * inward };
    const outAngle = Math.atan2(a.dy, a.dx);
    const theta = outAngle - (flip < 0 ? Math.PI - m.tip : m.tip) + (rng() - 0.5) * 0.35;
    let lo = 0.06,
      hi = Math.min(3.5, shape.extent / Math.max(8, Math.sqrt(m.area)));
    const at = (s: number) => place(m, anchor, s * aspect * flip, s / aspect, theta);
    if (!contained(at(lo), shape)) continue;
    for (let it = 0; it < 7; it++) {
      const mid = (lo + hi) / 2;
      if (contained(at(mid), shape)) lo = mid;
      else hi = mid;
    }
    const p = at(lo);
    if (contained(p, shape)) poses.push(p);
  }
  return poses;
}

/** V5.5: Single-pass unique solid-black pixel counter to identify weakest interior layers in O(1) pass. */
function fastWeakestLayers(stack: readonly Pose[], g: Grid, threshold: number): number[] {
  const n = g.zone.length;
  const count = new Uint16Array(n);
  const owner = new Int16Array(n).fill(-1);
  for (let idx = 0; idx < stack.length; idx++) {
    footprint(stack[idx], g, (i, c) => {
      if (g.zone[i] !== 1) return;
      if (isSolidBlack(c[0], c[1], c[2], c[3], threshold)) {
        count[i]++;
        owner[i] = idx;
      }
    });
  }
  const unique = new Int32Array(stack.length);
  for (let i = 0; i < n; i++) if (count[i] === 1 && owner[i] >= 0) unique[owner[i]]++;
  return Array.from({ length: Math.max(0, stack.length - 2) }, (_, idx) => ({ idx, cost: unique[idx] }))
    .sort((a, b) => a.cost - b.cost)
    .slice(0, 4)
    .map(x => x.idx);
}

/** V5.5: Seal outer rim gaps and underlay lines by inserting flush-aligned & frontier-finger
 * strokes underneath the existing stack (or fast 1-for-1 swapping weakest interior layers at budget). */
export async function sealRimUnderlay(
  start: Pose[],
  workShape: Shape,
  rimPool: readonly Material[],
  threshold: number,
  patchLimit: number,
  tick: Checkpoint,
  current: () => BlackFillV2Result,
  inspect: (trial: Pose[]) => Promise<unknown>,
  seed: number,
  maxAdds = 4,
  maxSwaps = 2
): Promise<Pose[]> {
  let stack = start.slice();
  if (!rimPool.length || !stack.length) return stack;
  const g = workShape.grid;
  const poolArr = rimPool as Material[];
  const tryPicks = async (base: Pose[], top: Float32Array, picks: { pose: Pose; under: boolean; score: number }[], polishSeed: number) => {
    if (!picks.length) return null;
    const topPick = picks[0];
    const polished = await slideAlongEdge(topPick.pose, workShape, q => scoreSingleCandidate(q, topPick.under, top, workShape, threshold), tick, polishSeed);
    const ordered = [{ pose: polished, under: topPick.under }, ...picks];
    for (const { pose, under } of ordered) {
      const trial = under ? [pose, ...base] : [...base, pose];
      const prev = current();
      await inspect(trial);
      if (current() !== prev) return trial;
    }
    return null;
  };
  if (stack.length < patchLimit) {
    const addSteps = Math.min(maxAdds, patchLimit - stack.length);
    for (let step = 0; step < addSteps; step++) {
      const pause = tick('patch');
      if (pause) await pause;
      const top = buildTopBuffer(stack, g);
      const gaps = collectTargetGaps(stack, top, workShape, threshold);
      const seedBase = seed + step * 311;
      const candidates = [
        ...(gaps.length ? rimPoses(workShape, gaps, poolArr, seedBase, 340) : []),
        ...frontierFingerPoses(top, workShape, poolArr, threshold, seedBase + 17, 240)
      ];
      if (!candidates.length) break;
      const picks = screenCandidates(top, candidates, workShape, threshold);
      const next = await tryPicks(stack, top, picks, seedBase + 53);
      if (!next) break;
      stack = next;
    }
    return stack;
  }
  if (stack.length >= 6) {
    for (let round = 0; round < maxSwaps; round++) {
      const pause = tick('patch');
      if (pause) await pause;
      const weakest = fastWeakestLayers(stack, g, threshold);
      let swapped = false;
      for (const wIdx of weakest) {
        const rest = stack.filter((_, i) => i !== wIdx);
        const top = buildTopBuffer(rest, g);
        const gaps = collectTargetGaps(rest, top, workShape, threshold);
        const seedBase = seed + 9001 + round * 197 + wIdx;
        const candidates = [
          ...(gaps.length ? rimPoses(workShape, gaps, poolArr, seedBase, 300) : []),
          ...frontierFingerPoses(top, workShape, poolArr, threshold, seedBase + 17, 200)
        ];
        if (!candidates.length) continue;
        const picks = screenCandidates(top, candidates, workShape, threshold);
        const next = await tryPicks(rest, top, picks, seedBase + 53);
        if (next) {
          stack = next;
          swapped = true;
          break;
        }
      }
      if (!swapped) break;
    }
  }
  return stack;
}
