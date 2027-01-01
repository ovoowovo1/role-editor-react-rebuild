import { composite, contained, toWorld } from './compositor';
import { contourFit } from './contourFit';
import { randomSource, transformed } from './layoutGenerator';
import { repack } from './layoutOptimizer';
import { cell } from './shapeAnalysis';
import { BLACK_CHROMA_LIMIT, isColorLeak } from './qualityValidator';
import type { Checkpoint, Pose, Shape } from './types';

// Median of 579 adjacent transitions from 191 runs (analyzeBlackStrokes.ts).
// Only propose extra strokes. Never override containment or colour validation.
const prior = { advance: 0.187, turn: (4.01 * Math.PI) / 180, terminal: 0.176, overlap: 0.491 };

export function budgets(n: number) {
  return [...new Set([0.8, 0.88, 0.96, 1].map(f => Math.max(1, Math.round(f * n))))];
}

function difficulty(shape: Shape) {
  const { grid: g } = shape;
  return Float32Array.from(g.zone, (z, i) => {
    if (z !== 1) return 0;
    const p = cell(g, i);
    let bend = 0,
      width = 0;
    const radius = g.step * 6;
    for (const edge of shape.outline) {
      if (Math.hypot(p.x - edge.point.x, p.y - edge.point.y) < radius) bend = Math.max(bend, Math.abs(Math.sin(edge.bend / 2)));
    }
    for (const delta of [3, -3, 3 * g.width, -3 * g.width]) width = Math.max(width, shape.distance[i + delta] ?? 0);
    return 1 + ((1 + bend) * g.step) / (g.step + shape.distance[i] + width * 0.4);
  });
}

type Candidate = { stack: Pose[]; score: number; key: string };
type Inspect = (stack: Pose[]) => Promise<unknown>;
const size = (p: Pose) => Math.sqrt(p.m.area * Math.abs(p.sx * p.sy));
const center = (p: Pose) => toWorld(p, p.m.core);

// Grow a new bottom stroke away from the pocket, so the current upper
// strokes can hide its tint. Follow the local run when one is available.
function reverseStroke(stack: Pose[], i: number, shape: Shape, side: number, learned: boolean) {
  const p = stack[i],
    a = center(p),
    b = i + 1 < stack.length ? center(stack[i + 1]) : shape.focus;
  const angle = Math.atan2(a.y - b.y, a.x - b.x) + side * (learned ? prior.turn : 0.11);
  const stride = learned ? (i >= stack.length - 2 ? prior.terminal : prior.advance) : 0.24;
  const step = size(p) * stride;
  return transformed(p, step * Math.cos(angle), step * Math.sin(angle), side * (learned ? prior.turn : 0), 1);
}

export async function fitPrior(stack: Pose[], shape: Shape, threshold: number, tick: Checkpoint, inspect: Inspect) {
  const trials: Pose[][] = [];
  for (let i = stack.length - 2; i >= 0; i--) {
    for (const side of [-1, 1]) {
      const p = reverseStroke(stack, i + 1, shape, side, true);
      if (!contained(p, shape)) continue;
      const q = stack.slice();
      q[i] = p;
      trials.push(q);
    }
  }
  const ranked = await rank(trials, shape, threshold, tick, difficulty(shape));
  for (const q of ranked.slice(0, 2)) await contourFit(q.stack, shape, threshold, tick, inspect, 1);
}

async function rank(trials: Pose[][], shape: Shape, threshold: number, tick: Checkpoint, weights: Float32Array) {
  const out: Candidate[] = [],
    seen = new Set<string>(),
    g = shape.grid;
  const pixels = new Uint8Array(g.zone.length * 4);
  for (const stack of trials) {
    const key = stack.map(p => [p.m.part.code, p.x, p.y, p.sx, p.sy, p.deg].join(',')).join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    pixels.fill(0);
    composite(stack, g, pixels);
    let score = 0;
    for (let i = 0; i < weights.length; i++)
      if (weights[i]) {
        const j = i * 4,
          a = pixels[j + 3],
          hi = Math.max(pixels[j], pixels[j + 1], pixels[j + 2]);
        const chroma = hi - Math.min(pixels[j], pixels[j + 1], pixels[j + 2]);
        if (isColorLeak(pixels[j], pixels[j + 1], pixels[j + 2], a, threshold)) score -= 20;
        else if (hi <= threshold && chroma <= BLACK_CHROMA_LIMIT) score += weights[i] * (a >= 245 ? 1 : a / 510);
        score -= 40 * Math.max(0, (shape.contrast?.[i] ?? 0) * (1 - a / 255)) ** 2;
      }
    out.push({ score, key, stack });
    const pause = tick('optimize', 1);
    if (pause) await pause;
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 12);
}

export async function exploreLayouts(
  source: Pose[],
  limit: number,
  shape: Shape,
  fine: Shape,
  threshold: number,
  dictionary: Pose[],
  tick: Checkpoint,
  inspect: Inspect,
  learned: boolean,
  pass: number
) {
  const random = randomSource(173 * pass + limit),
    weights = difficulty(shape);
  // Keep the independent fit as an elite. Repacking is internal only and
  // starts with a fresh draft, never by deleting from the published best.
  for (const n of budgets(Math.min(limit, source.length)).reverse()) {
    const initial = source.length > n ? await repack(source, n, shape, threshold, tick, inspect, 80) : source.slice();
    if (!initial.length) continue;
    let fitted = await contourFit(initial, shape, threshold, tick, inspect, n === limit ? 5 : 1, 12);
    if (n === limit) fitted = await contourFit(fitted, fine, threshold, tick, inspect, 3, 32);
    let beam = [fitted];
    for (let round = 0; round < 3; round++) {
      const trials = beam.slice();
      for (const parent of beam) {
        const len = parent.length;
        for (let t = 0; t < (round ? 6 : 24); t++) {
          const child = parent.slice(),
            i = Math.floor(random() * len),
            p = child[i],
            a = center(p);
          const sign = random() < 0.5 ? 1 : -1;
          switch (t % 6) {
            case 0: {
              const j = (i + 1) % len;
              [child[i], child[j]] = [child[j], child[i]];
              break;
            }
            case 1:
              child[i] = reverseStroke(parent, i, shape, sign, learned);
              break;
            case 2: {
              // Remove neighbouring strokes and rebuild the local patch
              // using pre-fitted silhouettes, including other materials.
              let nearest = Infinity,
                chosen = p;
              for (let k = 0; k < 80 && dictionary.length; k++) {
                const q = dictionary[Math.floor(random() * dictionary.length)],
                  b = center(q);
                const cost = Math.hypot(a.x - b.x, a.y - b.y) + Math.abs(size(q) - size(p)) * 0.4;
                if (cost < nearest) {
                  nearest = cost;
                  chosen = q;
                }
              }
              child[i] = chosen;
              if (i > 0) child[i - 1] = reverseStroke(child, i, shape, sign, learned);
              break;
            }
            default: {
              let start = i,
                end = Math.min(len, i + (t % 6 === 3 ? 2 : 3 + Math.floor(random() * 3)));
              if (t % 6 === 5) {
                const linked = (j: number) => {
                  const b = center(parent[j]),
                    c = center(parent[j + 1]);
                  return Math.hypot(b.x - c.x, b.y - c.y) < (learned ? 1 - prior.overlap : 0.55) * (size(parent[j]) + size(parent[j + 1]));
                };
                while (start > 0 && linked(start - 1)) start--;
                end = i + 1;
                while (end < len && linked(end - 1)) end++;
              }
              const theta = random() * Math.PI * 2,
                shift = shape.grid.step * (0.2 + random());
              for (let j = start; j < end; j++)
                child[j] = transformed(child[j], shift * Math.cos(theta), shift * Math.sin(theta), sign * 0.018, 1 + 0.015 * sign);
            }
          }
          if (child.every((q, j) => q === parent[j] || contained(q, shape))) trials.push(child);
        }
      }
      beam = (await rank(trials, shape, threshold, tick, weights)).map(q => q.stack);
      if (beam.length) await inspect(beam[0]);
    }
    if (beam[0]) await contourFit(beam[0], shape, threshold, tick, inspect, 1, 20);
  }
}
