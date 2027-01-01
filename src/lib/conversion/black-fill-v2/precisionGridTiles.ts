import { poseBounds, posesIntersectingTile, tileIntersectsAny, type PoseBox } from './poseBounds';
import type { Grid, Pose } from './types';

export interface GridTileBlock {
  x: number;
  y: number;
  grid: Grid;
}

export function sliceGridTiles(
  grid: Grid,
  tileSize: number
): { blocks: GridTileBlock[]; remainingZone1: Int32Array } {
  const { width, height, step, zone } = grid;
  const blocks: GridTileBlock[] = [];
  const blockZone1: number[] = [];
  for (let y = 0; y < height; y += tileSize) {
    for (let x = 0; x < width; x += tileSize) {
      const w = Math.min(width - x, tileSize);
      const h = Math.min(height - y, tileSize);
      const z = new Uint8Array(w * h);
      for (let r = 0; r < h; r++) {
        z.set(zone.subarray((y + r) * width + x, (y + r) * width + x + w), r * w);
      }
      let cap = 0;
      for (let i = 0; i < z.length; i++) if (z[i] === 1) cap++;
      blockZone1.push(cap);
      blocks.push({
        x,
        y,
        grid: {
          width: w,
          height: h,
          x: grid.x + x * step,
          y: grid.y + y * step,
          step,
          zone: z,
          total: 0
        }
      });
    }
  }
  const remainingZone1 = new Int32Array(blocks.length);
  for (let i = blocks.length - 2; i >= 0; i--) {
    remainingZone1[i] = remainingZone1[i + 1] + blockZone1[i + 1];
  }
  return { blocks, remainingZone1 };
}

/**
 * Return bounding boxes of added/removed poses when all surviving poses preserve
 * relative z-order. Handles duplicate Pose object references safely via index queues.
 * Otherwise return null to fall back cleanly to the general full-tile scan.
 */
export function computeDirtyBoxes(priorStack: readonly Pose[], nextStack: readonly Pose[]): PoseBox[] | null {
  const priorQueues = new Map<Pose, number[]>();
  const priorHead = new Map<Pose, number>();
  for (let i = 0; i < priorStack.length; i++) {
    const p = priorStack[i];
    let q = priorQueues.get(p);
    if (!q) {
      q = [];
      priorQueues.set(p, q);
      priorHead.set(p, 0);
    }
    q.push(i);
  }
  const dirty: PoseBox[] = [];
  const matched = new Uint8Array(priorStack.length);
  let lastOrder = -1;
  for (let i = 0; i < nextStack.length; i++) {
    const p = nextStack[i];
    const q = priorQueues.get(p);
    if (!q) {
      dirty.push(poseBounds(p));
      continue;
    }
    const h = priorHead.get(p)!;
    if (h >= q.length) {
      dirty.push(poseBounds(p));
      continue;
    }
    const prevIdx = q[h];
    priorHead.set(p, h + 1);
    if (prevIdx < lastOrder) return null;
    lastOrder = prevIdx;
    matched[prevIdx] = 1;
  }
  for (let i = 0; i < priorStack.length; i++) {
    if (!matched[i]) dirty.push(poseBounds(priorStack[i]));
  }
  return dirty;
}

function samePoseStack(a: readonly Pose[], b: readonly Pose[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Determine whether a tile must be re-evaluated for `stack` relative to `beforeStack`.
 * Returns the intersecting local pose stack if re-evaluation is required, or `null` to reuse `before`.
 */
export function selectDirtyTilePoses(
  stack: readonly Pose[],
  beforeStack: readonly Pose[] | undefined,
  dirtyBoxes: readonly PoseBox[] | null,
  boxes: readonly PoseBox[] | null,
  g: Grid,
  step: number
): Pose[] | null {
  if (dirtyBoxes !== null && beforeStack) {
    if (!tileIntersectsAny(g, step, dirtyBoxes)) return null;
    const local = posesIntersectingTile(stack, null, g, step);
    return samePoseStack(local, beforeStack) ? null : local;
  }
  const local = posesIntersectingTile(stack, boxes, g, step);
  if (beforeStack && samePoseStack(local, beforeStack)) return null;
  return local;
}
