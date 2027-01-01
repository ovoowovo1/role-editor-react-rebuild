import { toWorld } from './compositor';
import type { Grid, Pose } from './types';

export interface PoseBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  cx: number;
  cy: number;
  area: number;
}

const boundsCache = new WeakMap<Pose, PoseBox>();

/** Bound the full bilinear footprint, including transparent texels around the sprite. */
export function poseBounds(p: Pose): PoseBox {
  const cached = boundsCache.get(p);
  if (cached) return cached;
  const m = p.m;
  const c = toWorld(p, { x: m.originX + m.width / 2, y: m.originY + m.height / 2 });
  const w = ((m.width + 1) * Math.abs(p.sx)) / 2;
  const h = ((m.height + 1) * Math.abs(p.sy)) / 2;
  const rx = Math.abs(p.cos) * w + Math.abs(p.sin) * h;
  const ry = Math.abs(p.sin) * w + Math.abs(p.cos) * h;
  const box: PoseBox = {
    left: c.x - rx,
    right: c.x + rx,
    top: c.y - ry,
    bottom: c.y + ry,
    cx: c.x,
    cy: c.y,
    area: rx * ry * 4
  };
  boundsCache.set(p, box);
  return box;
}

export function boxesOverlap(a: PoseBox, b: PoseBox): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

export function boxDistance(a: PoseBox, b: PoseBox): number {
  const dx = Math.max(0, a.left - b.right, b.left - a.right);
  const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
  return Math.hypot(dx, dy);
}

export function tileIntersectsAny(g: Grid, step: number, dirtyBoxes: readonly PoseBox[]): boolean {
  const left = g.x;
  const right = g.x + g.width * step;
  const top = g.y;
  const bottom = g.y + g.height * step;
  for (let i = 0; i < dirtyBoxes.length; i++) {
    const b = dirtyBoxes[i];
    if (b.left <= right && b.right >= left && b.top <= bottom && b.bottom >= top) {
      return true;
    }
  }
  return false;
}

export function posesIntersectingTile(
  stack: readonly Pose[],
  boxes: readonly PoseBox[] | null,
  g: Grid,
  step: number
): Pose[] {
  const gRight = g.x + g.width * step;
  const gBottom = g.y + g.height * step;
  const local: Pose[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    const b = boxes ? boxes[i] : poseBounds(p);
    if (b.left <= gRight && b.right >= g.x && b.top <= gBottom && b.bottom >= g.y) {
      local.push(p);
    }
  }
  return local;
}
