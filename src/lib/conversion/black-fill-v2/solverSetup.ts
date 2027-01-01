import { backdrop, backdropPixels } from './backdrop';
import { cell, makeGrid } from './shapeAnalysis';
import type { BlackFillV2Progress, BlackFillV2Result, Checkpoint, FillRequest, Grid, Phase, Shape } from './types';

export interface SolverLayerCap {
  unlimited: boolean;
  cap: number;
}

export function resolveSolverLayerCap(
  options: Pick<FillRequest['options'], 'maxLayerCount' | 'preferredLayerCount'>
): SolverLayerCap | null {
  const { maxLayerCount, preferredLayerCount } = options;
  if (maxLayerCount !== undefined && (!Number.isInteger(maxLayerCount) || maxLayerCount < 1)) {
    return null;
  }
  const unlimited = maxLayerCount === undefined && !Number.isFinite(preferredLayerCount);
  const cap =
    maxLayerCount !== undefined
      ? maxLayerCount
      : unlimited
        ? Infinity
        : Math.max(160, Math.round(preferredLayerCount));
  return { unlimited, cap };
}

export async function refineSolverShape(
  request: FillRequest,
  shape: Shape,
  resolution: number,
  tick: Checkpoint
): Promise<Shape> {
  const step = Math.max(1e-4, shape.extent / resolution);
  const grid = makeGrid(shape.polygon, shape.dumps ?? shape.dump, step);
  return buildResampledFineShape(request, shape, grid, tick);
}

export async function buildResampledFineShape(
  request: FillRequest,
  shape: Shape,
  grid: Grid,
  tick: Checkpoint
): Promise<Shape> {
  const srcG = shape.grid;
  const distance = Float32Array.from(grid.zone, (_, i) => {
    const p = cell(grid, i);
    const gx = Math.max(0, Math.min(srcG.width - 1, Math.floor((p.x - srcG.x) / srcG.step)));
    const gy = Math.max(0, Math.min(srcG.height - 1, Math.floor((p.y - srcG.y) / srcG.step)));
    return shape.distance[gx + gy * srcG.width] ?? 0;
  });
  const contrast = await backdrop(request, grid, tick);
  const backdropRgba = await backdropPixels(request, grid, tick);
  return { ...shape, grid, contrast, backdropRgba, distance };
}

export interface SolverProgressControl {
  signal?: AbortSignal;
  stop?: () => boolean;
  onProgress?: (p: BlackFillV2Progress) => void;
}

export function createSolverProgressRunner(
  control: SolverProgressControl,
  getPass: () => number,
  getBest: () => BlackFillV2Result | null,
  getStage?: () => Phase | undefined
) {
  const start = performance.now();
  let last = start;
  let lastUpdate = start;
  let layouts = 0;
  const stop = Symbol('stop');

  function report(phase: Phase, preview?: BlackFillV2Progress['diagnostic']) {
    lastUpdate = performance.now();
    control.onProgress?.({
      phase: getStage?.() ?? phase,
      layouts,
      pass: getPass(),
      elapsedMs: Math.round(lastUpdate - start),
      best: getBest(),
      diagnostic: preview
    });
  }

  const tick: Checkpoint = (phase, count = 0) => {
    layouts += count;
    if (control.signal?.aborted || control.stop?.()) throw stop;
    const now = performance.now();
    if (now - lastUpdate >= 140) report(phase);
    if (now - last >= 45) {
      last = now;
      return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        if (control.signal?.aborted || control.stop?.()) throw stop;
      });
    }
    return undefined;
  };

  return {
    stop,
    report,
    tick,
    addLayouts: (delta: number) => {
      layouts += delta;
    }
  };
}
