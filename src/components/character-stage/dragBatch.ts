import { Container, type DisplayObject } from 'pixi.js';
import type { StageSceneState } from './types';
import type { DragPreview } from '../../types/collab';

const MIN_BATCH = 128;
const MAX_EDGE = 2048;

function cacheBounded(root: Container, resolution: number) {
  const { width, height } = root.getLocalBounds();
  const edge = Math.max(width, height);
  if (!(edge > 0 && (edge + 64) * resolution <= MAX_EDGE)) return false;
  root.cacheAsBitmapResolution = resolution;
  root.cacheAsBitmap = true;
  return true;
}

// Called only during steady motion. A single consecutive run can be moved
// as a unit without crossing a head, reference image or another peer's layer.
export function beginDragBatch(scene: StageSceneState, drag: DragPreview) {
  const root = scene.disguiseRoot;
  const positions = scene.remoteDragPositions;
  const glows = scene.peerGlowLayer;
  if (!positions || positions.size < MIN_BATCH || positions.size !== drag.items.length ||
      !root || scene.failedTextures.size || scene.selectionDragVisualsById?.size ||
      !glows || glows.groups.size !== 1) return;
  const [group] = glows.groups.values();
  const moving = new Set<Container>();
  for (const item of drag.items) {
    const display = scene.decoDisplays.get(item.id)?.container;
    if (!display || display.parent !== root || !positions.has(item.id)) return;
    moving.add(display);
  }
  for (const id of group.visuals.keys()) if (!positions.has(id)) return;
  const first = root.children.findIndex(child => moving.has(child as Container));
  if (first < 0) return;
  for (let i = first; i < first + moving.size; i++) {
    if (!moving.has(root.children[i] as Container)) return;
  }

  const batch = new Container();
  batch.eventMode = 'none';
  const children = root.removeChildren(first, first + moving.size);
  for (const child of children) batch.addChild(child);
  root.addChildAt(batch, first);
  // Keep the original transforms, hit shapes and glow filter. At high zoom
  // use ordinary vector transforms rather than magnifying a low-res bitmap.
  const scale = Math.hypot(root.worldTransform.a, root.worldTransform.b);
  if (scale > 0 && scale <= 1.01) {
    const resolution = Math.min(2, window.devicePixelRatio || 1);
    cacheBounded(batch, resolution);
    cacheBounded(group.root, resolution);
  }
  const origin = drag.items[0];
  const point = positions.get(origin.id)!;
  const dx = point.x - origin.x, dy = point.y - origin.y;
  return {
    moving: true,
    move(next: DragPreview) {
      batch.position.set(next.dx - dx, next.dy - dy);
      group.root.position.copyFrom(batch.position);
    },
    release() {
      batch.cacheAsBitmap = false;
      group.root.cacheAsBitmap = false;
      group.root.position.set(0, 0);
      const index = root.getChildIndex(batch);
      const trailing = root.removeChildren(index + 1);
      root.removeChild(batch);
      const items = batch.removeChildren();
      addChildren(root, items);
      addChildren(root, trailing);
      batch.destroy();
      for (const [id, point] of positions) {
        scene.decoDisplays.get(id)?.container.position.copyFrom(point);
        group.visuals.get(id)?.visual.position.copyFrom(point);
      }
    }
  };
}

function addChildren(parent: Container, children: DisplayObject[]) {
  for (let i = 0; i < children.length; i += 512) parent.addChild(...children.slice(i, i + 512));
}

// During a small drag, cache only large consecutive runs of stationary
// decorations. Heads, reference images, overlays and moving decorations
// stay in their existing place between runs.
export function beginStaticDragCache(scene: StageSceneState, drag: DragPreview) {
  const root = scene.disguiseRoot;
  if (!root || scene.decoDisplays.size < 1000 || scene.failedTextures.size || drag.items.length > 4) return;
  const scale = Math.hypot(root.worldTransform.a, root.worldTransform.b);
  if (!(scale > 0 && scale <= 1.01)) return;
  const resolution = Math.min(2, window.devicePixelRatio || 1);
  const moving = new Set(drag.items.map(item => item.id));
  const stationary = new Set<DisplayObject>();
  for (const [id, { container }] of scene.decoDisplays) {
    if (!moving.has(id)) stationary.add(container);
  }
  const original = root.children.slice();
  const updated: DisplayObject[] = [];
  const caches: Container[] = [];
  let start = 0;
  while (start < original.length) {
    let end = start;
    while (end < original.length && stationary.has(original[end])) end++;
    if (end - start >= MIN_BATCH) {
      const run = original.slice(start, end);
      const cache = new Container();
      cache.eventMode = 'none';
      addChildren(cache, run);
      if (cacheBounded(cache, resolution)) {
        updated.push(cache);
        caches.push(cache);
      } else {
        cache.removeChildren();
        cache.destroy();
        updated.push(...run);
      }
      start = end;
    } else {
      updated.push(original[start++]);
    }
  }
  root.removeChildren();
  addChildren(root, updated);
  if (!caches.length) return;
  return {
    moving: false,
    move(_next: DragPreview) { /* The stationary runs keep their position. */ },
    release() {
      root.removeChildren();
      for (const cache of caches) {
        cache.cacheAsBitmap = false;
        cache.removeChildren();
        cache.destroy();
      }
      addChildren(root, original.filter((child) => !child.destroyed));
    }
  };
}

export function releaseDragBatch(scene: StageSceneState) {
  scene.dragBatch?.release();
  scene.dragBatch = undefined;
}
