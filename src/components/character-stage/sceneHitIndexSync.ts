import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import { buildDecorationHitIndex, type DecorationHitIndex, flushTranslations } from './decorationHitIndex';
import { orderCache } from './sceneChildOrder';
import { hideHoverHighlight } from './selectionControllerSync';
import type { StageSceneState } from './types';

const interactionLockCache = new WeakMap<StageSceneState, ReadonlySet<string> | undefined>();
const hitIndexSources = new WeakMap<DecorationHitIndex, readonly DecorationLayer[]>();
// Preview writers may replace entries in the same pending map.
const committedIndexOffsets = new WeakSet<{ x: number; y: number }>();
const MAX_INDEX_TRANSLATIONS = 16;

export function setDecorationInteractionEnabled(scene: StageSceneState, enabled: boolean, lockedReferenceImageIds?: ReadonlySet<string>): void {
  const prevLocked = interactionLockCache.get(scene);
  if (scene.decorationInteractionEnabled === enabled && prevLocked === lockedReferenceImageIds) return;
  scene.decorationInteractionEnabled = enabled;
  interactionLockCache.set(scene, lockedReferenceImageIds);
  if (!enabled) {
    hideHoverHighlight(scene);
  }
  for (const [id, { container }] of scene.referenceImageDisplays?.entries?.() ?? []) {
    const interactive = enabled && !lockedReferenceImageIds?.has(id);
    container.eventMode = interactive ? 'static' : 'none';
    container.cursor = interactive ? 'pointer' : 'default';
  }
}

export function ensureDecorationHitIndex(scene: StageSceneState, role: RoleDocument): DecorationHitIndex {
  if (!scene.decorationHitIndex) {
    const effectiveOrder = scene.layerOrder.length ? scene.layerOrder : layerIdsForRole(role).reverse();
    const previews = scene.remoteDragPositions;
    const decorations = previews?.size
      ? role.decorations.map(layer => {
          const point = previews.get(layer.id);
          return point ? { ...layer, ...point, ...scene.remoteTransformPositions?.get(layer.id) } : layer;
        })
      : role.decorations;
    scene.decorationHitIndex = buildDecorationHitIndex(decorations, scene.decoDisplays, effectiveOrder);
    if (!previews?.size) hitIndexSources.set(scene.decorationHitIndex, role.decorations);
  }
  flushTranslations(scene.decorationHitIndex);
  return scene.decorationHitIndex;
}

export function queueHitIndexTranslations(
  scene: StageSceneState,
  role: RoleDocument,
  changes: ReadonlySet<number> | null,
  activeDragIds?: ReadonlySet<string> | null
): boolean {
  const hitIndex = scene.decorationHitIndex;
  const previous = scene.displaySync;
  if (
    !hitIndex ||
    !previous ||
    !changes?.size ||
    changes.size > MAX_INDEX_TRANSLATIONS ||
    previous.pending.size ||
    scene.dragBatch ||
    activeDragIds?.size ||
    scene.remoteDragPositions?.size ||
    scene.remoteTransformPositions?.size ||
    hitIndexSources.get(hitIndex) !== previous.decorations ||
    previous.decorations.length !== role.decorations.length ||
    orderCache.get(scene)?.roleLayerOrder !== role.layerOrder
  )
    return false;

  const queued = hitIndex.pending;
  if (queued?.size) {
    if (queued.size > MAX_INDEX_TRANSLATIONS) return false;
    for (const point of queued.values()) if (!committedIndexOffsets.has(point)) return false;
  }
  const offsets = new Map(queued);
  for (const index of changes) {
    const before = previous.decorations[index];
    const after = role.decorations[index];
    if (
      !before ||
      !after ||
      before.id !== after.id ||
      before.code !== after.code ||
      before.assetId !== after.assetId ||
      before.rotation !== after.rotation ||
      before.scaleX !== after.scaleX ||
      before.scaleY !== after.scaleY ||
      before.opacity !== after.opacity ||
      before.visible !== after.visible ||
      !Number.isFinite(after.x) ||
      !Number.isFinite(after.y)
    )
      return false;
    const entry = hitIndex.entriesById.get(before.id);
    const display = scene.decoDisplays.get(before.id);
    const point = queued?.get(before.id);
    if (!entry || (point?.x ?? entry.tx) !== before.x || (point?.y ?? entry.ty) !== before.y || display?.appliedDecoration !== before) return false;
    const offset = { x: after.x, y: after.y };
    offsets.set(after.id, offset);
    if (offsets.size > MAX_INDEX_TRANSLATIONS) return false;
    committedIndexOffsets.add(offset);
  }
  hitIndex.pending = offsets;
  hitIndexSources.set(hitIndex, role.decorations);
  return true;
}
