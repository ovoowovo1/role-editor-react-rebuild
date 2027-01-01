import type { Container, Matrix } from 'pixi.js';

// Decoration containers normally live directly under the disguise root. Their
// local transform already maps points into the desired coordinate space.
export function directDisplayTransformInRoot(container: Container, root: Container): Matrix | null {
  if (container.parent !== root) return null;
  container.transform.updateLocalTransform();
  return container.transform.localTransform;
}

export function getDisplayRootPosition(container: Container, root: Container): { x: number; y: number } {
  const direct = directDisplayTransformInRoot(container, root);
  if (direct) return { x: direct.tx, y: direct.ty };
  const global = container.toGlobal({ x: 0, y: 0 });
  const local = root.toLocal(global);
  return { x: local.x, y: local.y };
}

export function transformLocalBounds(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  a: number,
  b: number,
  c: number,
  d: number,
  tx: number,
  ty: number
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const x0 = a * minX + c * minY + tx;
  const y0 = b * minX + d * minY + ty;
  const x1 = a * maxX + c * minY + tx;
  const y1 = b * maxX + d * minY + ty;
  const x2 = a * minX + c * maxY + tx;
  const y2 = b * minX + d * maxY + ty;
  const x3 = a * maxX + c * maxY + tx;
  const y3 = b * maxX + d * maxY + ty;

  const outMinX = Math.min(x0, x1, x2, x3);
  const outMinY = Math.min(y0, y1, y2, y3);
  const outMaxX = Math.max(x0, x1, x2, x3);
  const outMaxY = Math.max(y0, y1, y2, y3);
  if (!Number.isFinite(outMinX) || !Number.isFinite(outMinY) || !Number.isFinite(outMaxX) || !Number.isFinite(outMaxY)) {
    return null;
  }
  return { minX: outMinX, minY: outMinY, maxX: outMaxX, maxY: outMaxY };
}
