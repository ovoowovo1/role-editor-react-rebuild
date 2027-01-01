import { distancePointToSegmentSquared } from '../pinOutlineGeometry';
import { composite, contained, footprint, place, toWorld } from './compositor';
import type { Checked, RedundancyReport } from './precision';
import { cell } from './shapeAnalysis';
import type { Grid, Pose, Shape } from './types';
import type { WhiteMaterialSpec } from './whiteFillGeometry';

export type WhiteTrial = 'branch' | 'recycle' | 'edge' | 'micro' | 'shift' | 'pair';

// The topmost opaque texel hides everything below it. Rank low-contribution
// layers first, but leave the actual decision to the full-stack verifier.
function rankWhiteOpacity(stack: Pose[], grid: Grid, hidden: Float32Array, stop: () => boolean) {
  const ranks = [];
  for (let j = stack.length - 1; j >= 0; j--) {
    if (stop()) return [];
    let weight = 0;
    footprint(
      stack[j],
      grid,
      (i, c) => {
        const k = 4 * i + 3;
        const opacity = ((1 - hidden[k]) * c[3]) / 255;
        hidden[k] += opacity;
        if (grid.zone[i] === 1) weight += opacity;
      },
      hidden
    );
    ranks.push({ j, weight });
  }
  return ranks.sort((a, b) => a.weight - b.weight);
}

/** Fully occluded Royal fan layers can look unique in the solid-owner
 * heuristic even though upper alpha has already hidden them. Propose a
 * bounded low-visible-opacity batch, with smaller fallbacks on rejection.
 * The independent compact verifier must preserve all previous solid cells. */
export function createWhiteOpacityPruner(grid: Grid, rank: ((current: Checked) => RedundancyReport) | undefined, minNearlyHidden = 0) {
  const hidden = new Float32Array(grid.zone.length * 4);
  let source: Checked | undefined;
  let groups: number[][] = [];
  return (current: Checked): Pose[] | null => {
    if (source !== current) {
      source = current;
      hidden.fill(0);
      const lowOpacity = rankWhiteOpacity(current.stack, grid, hidden, () => false).filter(r => r.weight <= 0.01);
      // Only supplement the existing zero-owner pruner when a substantial
      // group is missed by that heuristic. Avoid spending exact verification
      // on ordinary zero-ranked layers that the compactor already handles.
      groups = [];
      if (lowOpacity.length < 8) return null;
      const report = rank?.(current);
      const candidates = (report ? lowOpacity.filter(({ j }) => report.soleSolid[j] > 0 && report.soleMask[j] === 0) : lowOpacity).slice(0, 12);
      // Atomic reuse needs a stronger occlusion signal than ordinary
      // lossless deletion because the released slots must fund a safe band.
      if (candidates.length < 8 || candidates.filter(r => r.weight <= 1e-7).length < minNearlyHidden) return null;
      const weak = candidates.map(r => r.j);
      groups = [weak.slice(0, 8), weak.slice(0, 4), weak.slice(4, 8), weak.slice(8)].filter(a => a.length >= 2);
    }
    const group = groups.shift();
    if (!group) return null;
    const drop = new Set(group);
    return current.stack.filter((_, i) => !drop.has(i));
  };
}

// Group the white frontier by nearest pocket. Interleave groups so a large
// boundary cannot consume the entire proposal window.
export function whiteFrontier(shape: Shape, grid: Grid, mask: Uint8Array, seed: number) {
  const pockets = shape.foci?.length ? shape.foci : [shape];
  const groups = pockets.map(() => [] as { x: number; y: number; angle: number; focus: number }[]);
  const w = grid.width;
  for (let i = 0; i < mask.length; i++) {
    if (grid.zone[i] !== 1 || mask[i] & 1) continue;
    let dx = 0,
      dy = 0,
      neighbors = 0;
    for (let y = -1; y <= 1; y++)
      for (let x = -1; x <= 1; x++) {
        if ((i % w) + x < 0 || (i % w) + x >= w) continue;
        const j = i + y * w + x;
        if (grid.zone[j] === 2 || mask[j] & 1) {
          dx += x;
          dy += y;
          neighbors++;
        }
      }
    // A one-sample hole surrounded by white has a zero net direction.
    if (!neighbors) continue;
    const p = cell(grid, i);
    let nearest = 0,
      distance = Infinity;
    pockets.forEach(({ focus }, k) => {
      const d = (p.x - focus.x) ** 2 + (p.y - focus.y) ** 2;
      if (d < distance) {
        distance = d;
        nearest = k;
      }
    });
    const f = pockets[nearest].focus;
    groups[nearest].push({ ...p, angle: Math.atan2(dy, dx), focus: Math.atan2(f.y - p.y, f.x - p.x) });
  }
  const anchors = [];
  for (let n = 0; n < 48; n++)
    for (const group of groups) {
      if (n < group.length) anchors.push(group[(Math.floor((n * group.length) / Math.min(48, group.length)) + seed * 31) % group.length]);
    }
  return anchors;
}

export function repairWhiteBudget(
  stack: Pose[],
  shape: Shape,
  grid: Grid,
  mask: Uint8Array,
  spec: WhiteMaterialSpec,
  threshold: number,
  cap: number,
  seed: number,
  stop: () => boolean,
  accept: (trial: Pose[], strategy: WhiteTrial) => boolean
) {
  if (!stack.length || stop()) return;
  const m = stack[0].m;
  const pivot = spec.contour?.center ?? spec.pivot;
  const opacity = new Float32Array(grid.zone.length * 4);
  const order = rankWhiteOpacity(stack, grid, opacity, stop).map(r => r.j);
  if (stop()) return;
  // A fitted contour is an average of antialiased pixels. Anchor tiny
  // placements at an actual opaque white texel instead.
  const anchorsWhite = [];
  for (let k = 0; k < m.rgba.length; k += 4) {
    if (m.rgba[k + 3] >= 245 && Math.min(m.rgba[k], m.rgba[k + 1], m.rgba[k + 2]) >= 255 - threshold)
      anchorsWhite.push({ x: m.originX + ((k / 4) % m.width) + 0.5, y: m.originY + Math.floor(k / 4 / m.width) + 0.5 });
  }
  const microPivot = anchorsWhite.length ? anchorsWhite[seed % anchorsWhite.length] : pivot;
  const without = (count: number) => {
    const drop = new Set(order.slice(0, count));
    return stack.filter((_, i) => !drop.has(i));
  };
  // Try batch removal first. If no lossless removal exists, exchange the
  // weakest layers atomically with a patch, never publishing a hole.
  if (stack.length >= cap && stack.length > 1) {
    for (const n of [8, 3, 1]) {
      if (stop()) return;
      if (n < stack.length && accept(without(n), 'recycle')) return;
    }
  }
  const anchors = whiteFrontier(shape, grid, mask, seed);
  const candidates: { q: Pose; gain: number; angle: number; micro: boolean }[] = [];
  for (const at of anchors) {
    if (stop()) return;
    // Keep one orientation tangent to the closest outline segment.
    let normal = at.angle,
      nearest = Infinity;
    for (let i = 0; i < shape.polygon.length; i++) {
      const a = shape.polygon[i],
        b = shape.polygon[(i + 1) % shape.polygon.length];
      const d = distancePointToSegmentSquared(at.x, at.y, a.x, a.y, b.x, b.y).distSq;
      if (d >= nearest) continue;
      nearest = d;
      normal = Math.atan2(b.y - a.y, b.x - a.x) + Math.PI / 2;
      if ((at.x - a.x) * Math.cos(normal) + (at.y - a.y) * Math.sin(normal) < 0) normal += Math.PI;
    }
    for (const angle of [at.angle, at.focus, normal, at.angle + ((seed % 5) - 2) * 0.19]) {
      for (const size of [0.16, 0.45, 0.9, 1.8, 3.6]) {
        const depth = size * grid.step;
        const width = depth * (size < 0.4 ? 1.5 : 2.8);
        const flip = seed % 2 ? 1 : -1;
        const origin = size < 0.4 ? microPivot : pivot;
        const q = spec.third ? place(m, at, depth, width * flip, angle, origin) : place(m, at, width * flip, depth, angle + Math.PI / 2, origin);
        if (!contained(q, shape)) continue;
        let gain = 0,
          leaks = 0;
        footprint(q, grid, (i, c) => {
          if (grid.zone[i] !== 1 || mask[i] & 1) return;
          const lo = Math.min(c[0], c[1], c[2]);
          const above = opacity[i * 4 + 3];
          const added = (1 - above) * c[3];
          if (above * 255 + added >= 244.5 && lo >= 255 - threshold) gain++;
          else if (added >= 24 && lo < 247 - threshold) leaks++;
        });
        if (gain && leaks <= 2) candidates.push({ q, gain: gain - 3 * leaks, angle, micro: size < 0.4 });
      }
    }
  }
  candidates.sort((a, b) => b.gain - a.gain);
  const single = without(Math.max(0, stack.length + 1 - cap));
  const pair = without(Math.max(0, stack.length + 2 - cap));
  for (const strategy of ['edge', 'pair', 'shift', 'micro'] as const) {
    let trials = 0;
    for (const { q, angle, micro } of candidates) {
      if (stop()) return;
      if (micro !== (strategy === 'micro')) continue;
      if (trials++ >= 4) break;
      if (strategy === 'pair') {
        if (pair.length + 2 > cap) break;
        const distance = Math.abs(spec.third ? q.sx : q.sy) * spec.baseGap;
        const r = {
          ...q,
          x: Math.round((q.x - distance * Math.cos(angle)) * 1000) / 1000,
          y: Math.round((q.y - distance * Math.sin(angle)) * 1000) / 1000
        };
        if (contained(r, shape) && accept([r, q, ...pair], strategy)) return;
      } else if (strategy === 'shift') {
        if (!single.length) continue;
        const distance = (p: Pose) => {
          const v = toWorld(p, pivot);
          return (v.x - q.x) ** 2 + (v.y - q.y) ** 2;
        };
        const near = single.reduce((a, b) => (distance(a) < distance(b) ? a : b));
        const d = grid.step * (seed % 2 ? 0.5 : -0.5);
        const moved = {
          ...near,
          x: Math.round((near.x + d * Math.cos(angle)) * 1000) / 1000,
          y: Math.round((near.y + d * Math.sin(angle)) * 1000) / 1000
        };
        if (contained(moved, shape) && accept([q, ...single.map(p => (p === near ? moved : p))], strategy)) return;
      } else if (accept([q, ...single], strategy)) return;
    }
  }
}

// Move one connected run without disturbing other pocket branches. Stretch
// relative to the innermost white edge to keep the coloured tip anchored.
export function stretchWhiteRun(stack: Pose[], shape: Shape, spec: WhiteMaterialSpec, index: number) {
  const pivot = spec.contour?.center ?? spec.pivot;
  const runs: [number, number][] = [];
  let lo = 0;
  for (let i = 1; i <= stack.length; i++) {
    const p = stack[i - 1],
      q = stack[i];
    if (
      q &&
      p.sx * q.sx > 0 &&
      p.sy * q.sy > 0 &&
      p.cos * q.cos + p.sin * q.sin > 0.999 &&
      Math.hypot(p.x - q.x, p.y - q.y) < 4 * Math.abs(spec.third ? p.sx : p.sy)
    )
      continue;
    if (i - lo >= 3) runs.push([lo, i - 1]);
    lo = i;
  }
  if (!runs.length) return;
  const [first, last] = runs[index % runs.length];
  const anchor = stack[last],
    at = toWorld(anchor, pivot);
  const phase = Math.floor(index / runs.length);
  const along = phase % 3 !== 2;
  const factor = 1 + [0.02, 0.055, 0.012, 0.1, 0.008, 0.035][phase % 6];
  const u = along === spec.third ? anchor.cos : -anchor.sin;
  const v = along === spec.third ? anchor.sin : anchor.cos;
  const next = stack.slice();
  for (let j = first; j <= last; j++) {
    const p = stack[j],
      edge = toWorld(p, pivot);
    const delta = ((edge.x - at.x) * u + (edge.y - at.y) * v) * (factor - 1);
    const q = place(
      p.m,
      { x: edge.x + delta * u, y: edge.y + delta * v },
      p.sx * (along === spec.third ? factor : 1),
      p.sy * (along === spec.third ? 1 : factor),
      Math.atan2(p.sin, p.cos),
      pivot
    );
    if (!contained(q, shape)) return;
    next[j] = q;
  }
  return next;
}

// Expand from a pocket boundary towards the adjacent unfilled rim. Each
// successive white edge covers the coloured body immediately below it.
export function pocketExtensions(
  stack: Pose[],
  shape: Shape,
  grid: Grid,
  mask: Uint8Array,
  spec: WhiteMaterialSpec,
  cap: number,
  threshold: number,
  stop: () => boolean,
  screen: (run: Pose[]) => boolean,
  submit: (trial: Pose[]) => boolean
) {
  const rim = spec.contour,
    pockets = shape.dumps;
  if (!rim || !spec.third || !pockets || pockets.length < 2 || !stack.length) return;
  const order = rankWhiteOpacity(stack, grid, new Float32Array(grid.zone.length * 4), stop).map(r => r.j);
  if (stop()) return;
  const m = stack[0].m;
  const pixels = composite(stack, grid);
  const overlay = pixels.slice();
  const lists = [];
  for (const poly of pockets) {
    const candidates = [];
    const step = Math.max(1, Math.floor(poly.length / 20));
    const scale = Math.sqrt(
      Math.abs(
        poly.reduce((sum, p, i) => {
          const q = poly[(i + 1) % poly.length];
          return sum + p.x * q.y - p.y * q.x;
        }, 0)
      ) / 2
    );
    for (let j = 0; j < poly.length; j += step) {
      const a = poly[j],
        b = poly[(j + 1) % poly.length];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const angle = Math.atan2(b.y - a.y, b.x - a.x) + Math.PI / 2;
      const c = Math.cos(angle),
        s = Math.sin(angle);
      for (const ratio of [0.034, 0.043, 0.027])
        for (const flip of [-1, 1]) {
          if (stop()) return;
          const depth = scale * ratio,
            width = scale * 0.045;
          const rotation = angle + Math.atan((rim.slope * depth) / (width * flip));
          const run: Pose[] = [];
          for (let n = 0; n < Math.min(32, cap); n++) {
            const d = (2 - n * 0.31) * depth;
            const span = width * (1 - 0.014 * n);
            const v = ((width - span) * flip * spec.effectiveLen) / 2;
            const q = place(m, { x: mid.x + c * d - v * s, y: mid.y + s * d + v * c }, depth, span * flip, rotation, rim.center);
            if (!contained(q, shape)) break;
            run.unshift(q);
          }
          if (run.length < 4) continue;
          if (!screen(run)) continue;
          overlay.set(pixels);
          composite(run, grid, overlay);
          let gain = 0,
            leaks = 0;
          for (let i = 0; i < mask.length; i++) {
            if (grid.zone[i] !== 1) continue;
            const k = 4 * i;
            if (pixels[k] === overlay[k] && pixels[k + 1] === overlay[k + 1] && pixels[k + 2] === overlay[k + 2] && pixels[k + 3] === overlay[k + 3]) continue;
            const lo = Math.min(overlay[k], overlay[k + 1], overlay[k + 2]);
            const chroma = Math.max(overlay[k], overlay[k + 1], overlay[k + 2]) - lo;
            gain += Number(overlay[k + 3] >= 245 && lo >= 255 - threshold && chroma <= Math.max(8, threshold)) - Number(mask[i] & 1);
            leaks += Number(overlay[k + 3] >= 24 && (lo < 247 - threshold || chroma > Math.max(8, threshold) + 4)) - Number(!!(mask[i] & 4));
          }
          if (gain > 0) candidates.push({ run, gain: gain - 100 * Math.max(0, leaks) });
        }
    }
    lists.push(candidates.sort((a, b) => b.gain - a.gain));
  }
  // Compete across pockets. Remove only in the trial copy, and validate
  // the entire replacement before publishing any part of the new branch.
  for (let round = 0; round < 6; round++) {
    const batch = lists.flatMap(list => list.slice(round, round + 1)).sort((a, b) => b.gain - a.gain);
    for (const { run } of batch) {
      if (stop()) return;
      const drop = new Set(order.slice(0, Math.max(0, stack.length + run.length - cap)));
      const base = stack.filter((_, i) => !drop.has(i));
      if (submit([...base, ...run])) return;
      if (stop()) return;
      const cut = Math.floor((base.length * 2) / 3);
      if (submit([...base.slice(0, cut), ...run, ...base.slice(cut)])) return;
    }
  }
}
