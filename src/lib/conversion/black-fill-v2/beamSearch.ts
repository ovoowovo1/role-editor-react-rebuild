import { contained, footprint, place, toWorld } from './compositor';
import { specializedPoses, transformed } from './layoutGenerator';
import { debtOf, edgeMask, flatten, groupDebt, innerMask, pop, type Stamp, stamp } from './occlusionPlanner';
import { strokeRuns } from './strokeRuns';
import type { Checkpoint, Material, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

interface Layout {
  mask: Int32Array;
  stack: Pose[];
  covered: number;
  score: number;
  hash: number;
}
interface Proposal {
  s: Stamp;
  gain: number;
  debt: number;
  score: number;
}

function retain<T extends { score: number }>(items: T[], item: T, limit: number) {
  if (items.length === limit && item.score <= items[items.length - 1].score) return;
  let i = items.length;
  while (i && items[i - 1].score < item.score) {
    items[i] = items[i - 1];
    i--;
  }
  items[i] = item;
  if (items.length > limit) items.pop();
}

// Rank a future layer against the whole outstanding debt, not just a local
// anchor. If the frontier branches, siblings can merge under one silhouette.
function rank(pool: Stamp[], mask: Int32Array, edge: Int32Array, debt?: Int32Array, priority?: Int32Array, branches = 2, minGain = 2, candidateLimit = 4) {
  const direct: Proposal[] = [],
    deferred: Proposal[] = [];
  for (const s of pool) {
    let gain = 0,
      tint = 0,
      boundary = 0,
      paid = 0,
      primary = 0;
    for (let j = 0; j < s.words.length; j++) {
      const w = s.words[j],
        visible = ~mask[w],
        fresh = s.solid[j] & visible,
        due = s.tint[j] & visible;
      gain += pop(fresh);
      tint += pop(due);
      boundary += pop(fresh & edge[w]);
      if (debt) {
        paid += pop(s.solid[j] & debt[w]);
        primary += pop(s.solid[j] & priority![w]);
      }
    }
    if (debt ? !primary || paid <= tint : gain < minGain) continue;
    // Area and contour gains, cancelled debt, future reduction potential,
    // concentration toward the terminal pocket and cost, all on [0,1].
    const scale = Math.max(1, gain + tint);
    const score =
      (0.3 * gain) / scale +
      0.25 * (debt ? paid / (paid + tint) : gain / scale) +
      (0.15 * boundary) / scale +
      0.15 * (1 - s.pose.m.ratio) +
      0.1 * s.inward +
      (0.05 * gain) / Math.max(gain, s.area);
    const utility = score * (debt ? paid - tint + 0.15 * primary + 0.04 * gain : (gain + boundary * 0.45) / (1 + tint / scale));
    const list = tint === 0 ? direct : deferred;
    const limit = debt ? branches : candidateLimit;
    if (list.length < limit || utility > list[limit - 1].score) retain(list, { s, gain, debt: tint, score: utility }, limit);
  }
  return { direct, deferred };
}

function route(initial: Proposal, layout: Layout, shape: Shape, edge: Int32Array, pool: Stamp[]) {
  const route = [initial.s];
  let pending = debtOf(initial.s, layout.mask);
  for (let step = 0; step < 3; step++) {
    const component = groupDebt(pending, shape.grid)[0];
    if (!component) break;
    const options = rank(pool, layout.mask, edge, pending, component.bits);
    const next =
      options.direct[0] && (!options.deferred.length || step === 2 || options.direct[0].score >= options.deferred[0].score * 0.7)
        ? options.direct[0]
        : options.deferred[0];
    if (!next) return null;
    pending = debtOf(next.s, layout.mask, pending);
    route.push(next.s);
  }
  return pending.some(Boolean) ? null : route;
}

// Keep three different ways to cover the outstanding colour. Prefer an
// occluder that also covers smaller disconnected cores in the same stroke.
export async function mixedRoute(initial: Stamp, mask: Int32Array, shape: Shape, edge: Int32Array, pool: Stamp[], room: number, tick: Checkpoint) {
  type Branch = { path: Stamp[]; pending: Int32Array; score: number };
  let beam: Branch[] = [{ path: [initial], pending: debtOf(initial, mask), score: 0 }];
  for (let length = 2; length <= Math.min(8, room); length++) {
    const next: Branch[] = [];
    for (const branch of beam) {
      const groups = groupDebt(branch.pending, shape.grid);
      if (!groups.length) return branch.path;
      const choices = rank(pool, mask, edge, branch.pending, groups[0].bits, 3);
      const pause = tick('occlude', 1);
      if (pause) await pause;
      for (const { s, score } of [...choices.direct, ...choices.deferred]) {
        if (branch.path.includes(s)) continue;
        const pending = debtOf(s, mask, branch.pending);
        const path = [...branch.path, s];
        if (!pending.some(Boolean)) return path;
        const remaining = pending.reduce((sum, w) => sum + pop(w), 0);
        retain(next, { path, pending, score: score - remaining }, 3);
      }
    }
    if (!next.length) break;
    beam = next;
  }
  return null;
}

/** Fit the next lower stroke before committing it. Moving it later can be
 * impossible once its neighbours have started relying on its opaque core. */
export function growStroke(p: Pose, mask: Int32Array, shape: Shape, threshold: number) {
  const wasm = getBlackFillWasmSync();
  if (wasm) {
    const best = wasm.optGrowStroke(shape, p, mask, threshold);
    return stamp(best, shape, threshold);
  }
  let best = p,
    score = -Infinity;
  function offer(trial: Pose) {
    if (!contained(trial, shape)) return;
    let gain = 0;
    footprint(trial, shape.grid, (i, c) => {
      if (shape.grid.zone[i] !== 1 || mask[i >>> 5] & (1 << (i & 31))) return;
      const hi = Math.max(c[0], c[1], c[2]);
      if (c[3] > 32 && (hi > threshold || hi - Math.min(c[0], c[1], c[2]) > 11)) gain -= 80;
      else gain += c[3] >= 245 ? 1 : c[3] / 510;
    });
    if (gain > score) {
      score = gain;
      best = trial;
    }
  }
  offer(p);
  for (const f of [0.2, 0.1, 0.05, 0.025, 0.012]) {
    const anchor = best,
      c = toWorld(anchor, p.m.core);
    const step = f * Math.sqrt(p.m.area * Math.abs(anchor.sx * anchor.sy));
    for (const sign of [-1, 1]) {
      offer(transformed(anchor, 0, 0, sign * f, 1));
      offer(transformed(anchor, 0, 0, 0, 1 + sign * f));
      offer(place(p.m, c, anchor.sx * (1 + sign * f), anchor.sy, (anchor.deg * Math.PI) / 180));
      offer(place(p.m, c, anchor.sx, anchor.sy * (1 + sign * f), (anchor.deg * Math.PI) / 180));
      for (const d of [-1, 0, 1]) offer(transformed(anchor, step * sign, step * d, 0, 1));
      offer(transformed(anchor, 0, step * sign, 0, 1));
      offer(transformed(anchor, (step * sign) / 2, 0, 0, 1 + f));
      offer(transformed(anchor, 0, (step * sign) / 2, 0, 1 + f));
    }
  }
  return stamp(best, shape, threshold);
}

/** Bounded beam of complete layouts, with the inner sequence painted last. */
export async function searchLayouts(
  shape: Shape,
  poses: Pose[],
  closing: Pose[],
  threshold: number,
  budget: number,
  tick: Checkpoint,
  inspect: (stack: Pose[]) => Promise<unknown>,
  materials?: Material[],
  compact = false,
  tuning?: { beamWidth?: number; beamCandidates?: number }
) {
  const pool: Stamp[] = [];
  const candidates = materials ? poses.concat(specializedPoses(shape, materials, poses)) : poses;
  for (const pose of candidates) {
    const s = stamp(pose, shape, threshold);
    if (s.area >= 3) pool.push(s);
    const pause = tick('layout');
    if (pause) await pause;
  }
  const edge = edgeMask(shape),
    initial = innerMask(closing, shape, threshold);
  let beam: Layout[] = [{ mask: initial, stack: closing, covered: initial.reduce((n, w) => n + pop(w), 0), score: 0, hash: 0 }];
  let best = 0;
  for (let depth = 0; depth < budget && beam.length; depth++) {
    const next: Layout[] = [];
    for (const layout of beam) {
      if (layout.stack.length >= budget) continue;
      const candLimit = tuning?.beamCandidates ?? 4;
      let { direct, deferred } = rank(pool, layout.mask, edge, undefined, undefined, 2, 2, candLimit);
      if (!direct.length && !deferred.length && layout.stack.length < budget) {
        ({ direct, deferred } = rank(pool, layout.mask, edge, undefined, undefined, 2, 1, candLimit));
      }
      const routes = direct.map(p => [p.s]);
      const room = budget - layout.stack.length;
      if (compact) {
        for (const p of direct.slice(0, 2)) {
          routes.push([growStroke(p.s.pose, layout.mask, shape, threshold)]);
          const pause = tick('layout', 101);
          if (pause) await pause;
        }
      }
      if (materials && room >= 2 && layout === beam[0]) {
        routes.push(...strokeRuns(layout.stack, layout.mask, shape, threshold, room));
      }
      if (layout.stack.length + 1 < budget)
        for (const p of deferred) {
          const path = route(p, layout, shape, edge, pool);
          if (path) routes.push(path);
          else if (materials && layout === beam[0] && p === deferred[0]) {
            const extended = await mixedRoute(p.s, layout.mask, shape, edge, pool, room, tick);
            if (extended) routes.push(extended);
          }
          const pause = tick('occlude', 1);
          if (pause) await pause;
        }
      for (const path of routes) {
        if (layout.stack.length + path.length > budget) continue;
        let mask = layout.mask;
        for (const s of path) mask = flatten(mask, s);
        let covered = 0,
          outline = 0,
          hash = 0;
        for (let i = 0; i < mask.length; i++) {
          covered += pop(mask[i]);
          outline += pop(mask[i] & edge[i]);
          hash = Math.imul(hash ^ mask[i], 16777619);
        }
        if (next.some(n => n.hash === hash)) continue;
        const stack = [...path.map(s => s.pose), ...layout.stack];
        const score =
          covered +
          0.4 * outline -
          ((compact ? 1 : 0.36) * (covered - layout.covered) * (path.length - 1)) / path.length -
          stack.length * shape.grid.total * 0.002;
        retain(next, { stack, score, covered, hash, mask }, tuning?.beamWidth ?? (compact ? 2 : materials ? 4 : 12));
      }
      const pause = tick('occlude', routes.length);
      if (pause) await pause;
    }
    beam = next;
    if (!beam.length) break;
    const top = beam[0];
    if (top.covered > best && (depth < 2 || depth % 4 === 3 || top.stack.length >= budget - 1)) {
      await inspect(top.stack);
      best = top.covered;
    }
    if (top.stack.length >= budget - 1) for (const other of beam.slice(1, 3)) await inspect(other.stack);
  }
}
