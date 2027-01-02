import { decorationTransformsBetween, layerIndex } from '../../lib/editor/decorationEdits';
import { decorationDisplayKey, decorationTransformKey } from '../../lib/stage/characterStageHelpers';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import { releaseDragBatch } from './dragBatch';
import { applyDecorationDisplayTransform, createDisguiseEntryDisplay } from './pixiVisuals';
import { syncReferenceImageDisplayRecords } from './referenceImageVisuals';
import { isDecorationDisplaySyncCurrent, orderCache, syncDisguiseChildOrder } from './sceneChildOrder';
import { ensureDecorationHitIndex, queueHitIndexTranslations, setDecorationInteractionEnabled } from './sceneHitIndexSync';
import { syncHeadLayerSelection, syncHoverHighlight, syncSelectionDragController } from './selectionControllerSync';
import type { ReferenceImageOptions, StageSceneState } from './types';

export { ensureDecorationHitIndex, isDecorationDisplaySyncCurrent, setDecorationInteractionEnabled, syncDisguiseChildOrder };

const referenceSyncCache = new WeakMap<
  StageSceneState,
  {
    images: readonly ReferenceImageLayer[];
    options: ReferenceImageOptions;
    lockedReferenceImageIds?: ReadonlySet<string>;
  }
>();

function selectedDecorationsFromLookup(decorationsById: Map<string, DecorationLayer>, selectedIds: readonly string[]): DecorationLayer[] {
  return selectedIds.map(id => decorationsById.get(id)).filter((deco): deco is DecorationLayer => Boolean(deco));
}

export function syncSelectionControllerForIds(scene: StageSceneState, selectedIds: readonly string[], hasActiveDrag = false, headGlowAlwaysOn = false): void {
  syncHeadLayerSelection(scene, selectedIds, headGlowAlwaysOn);
  syncSelectionDragController(scene, selectedDecorationsFromLookup(scene.decorationsById, selectedIds), hasActiveDrag);
}

export function syncDecorationDisplayRecords(scene: StageSceneState, role: RoleDocument, activeDragIds?: ReadonlySet<string> | null): void {
  const decorationsById = scene.decorationsById;
  const previous = scene.displaySync;
  if (previous?.decorations === role.decorations && previous.pending.size === 0) return;

  let membershipChanged = decorationsById.size !== role.decorations.length;
  const pending = new Set<string>();
  const changes = previous && decorationTransformsBetween(previous.decorations, role.decorations);
  const work = changes ? new Set(changes) : null;
  const keepHitIndex = !membershipChanged && queueHitIndexTranslations(scene, role, work, activeDragIds);
  releaseDragBatch(scene);
  if (work && previous?.pending.size) {
    const positions = layerIndex(role.decorations);
    for (const id of previous.pending) {
      const index = positions.get(id);
      if (index !== undefined) work.add(index);
    }
  }
  const indices = work ?? role.decorations.keys();
  for (const index of indices) {
    const deco = role.decorations[index];
    if (previous?.decorations[index] === deco && !previous.pending.has(deco.id)) continue;
    const known = decorationsById.get(deco.id);
    if (!known) membershipChanged = true;
    if (known !== deco) decorationsById.set(deco.id, deco);
    let record = scene.decoDisplays.get(deco.id);
    if (record?.appliedDecoration === deco) continue;
    const displayKey = decorationDisplayKey(deco);
    if (record && record.displayKey !== displayKey) {
      record.container.parent?.removeChild(record.container);
      if (!record.container.destroyed) record.container.destroy({ children: true });
      scene.decoDisplays.delete(deco.id);
      orderCache.delete(scene);
      record = undefined;
    }
    if (!record) {
      const container = createDisguiseEntryDisplay(deco, scene.failedTextures);
      if (!container) {
        pending.add(deco.id);
        continue;
      }
      container.eventMode = 'none';
      record = {
        container,
        displayKey,
        transformKey: ''
      };
      scene.decoDisplays.set(deco.id, record);
      orderCache.delete(scene);
    }

    const transformKey = decorationTransformKey(deco);
    const isActiveDragItem = activeDragIds?.has(deco.id) ?? false;
    if (record.transformKey !== transformKey && !isActiveDragItem) {
      applyDecorationDisplayTransform(record.container, deco);
      record.transformKey = transformKey;
    }
    if (isActiveDragItem) pending.add(deco.id);
    else record.appliedDecoration = deco;
  }

  if (membershipChanged) {
    const ids = new Set(role.decorations.map(deco => deco.id));
    for (const id of decorationsById.keys()) {
      if (ids.has(id)) continue;
      decorationsById.delete(id);
      const record = scene.decoDisplays.get(id);
      record?.container.parent?.removeChild(record.container);
      if (record && !record.container.destroyed) record.container.destroy({ children: true });
      scene.decoDisplays.delete(id);
    }
    orderCache.delete(scene);
  }
  if (!keepHitIndex || membershipChanged || pending.size) scene.decorationHitIndex = null;
  if (scene.hoverHighlightDecoId) {
    syncHoverHighlight(scene, resolveHoveredDecoration(scene, scene.hoverHighlightDecoId));
  }
  scene.displaySync = { decorations: role.decorations, pending };
}

export function resolveHoveredDecoration(scene: StageSceneState, id: string, fallbackDecorations?: readonly DecorationLayer[]): DecorationLayer | null {
  const hoverDeco = scene.decorationsById?.get(id) ?? fallbackDecorations?.find(deco => deco.id === id) ?? null;
  if (!hoverDeco) return null;
  const point = scene.remoteDragPositions?.get(id);
  const transform = scene.remoteTransformPositions?.get(id);
  return point || transform ? { ...hoverDeco, ...point, ...transform } : hoverDeco;
}

export function syncReferenceImages(
  scene: StageSceneState,
  images: readonly ReferenceImageLayer[],
  options: ReferenceImageOptions,
  lockedReferenceImageIds?: ReadonlySet<string>
): void {
  const previous = referenceSyncCache.get(scene);
  if (previous?.images === images && previous.options === options && previous.lockedReferenceImageIds === lockedReferenceImageIds) return;
  releaseDragBatch(scene);
  if (!previous || previous.images.length !== images.length || images.some(image => scene.referenceImageDisplays.get(image.id)?.displayKey !== image.src)) {
    orderCache.delete(scene);
  }
  scene.referenceImagesById.clear();
  for (const image of images) scene.referenceImagesById.set(image.id, image);
  syncReferenceImageDisplayRecords(
    scene.disguiseRoot,
    images,
    scene.referenceImageDisplays,
    options,
    scene.decorationInteractionEnabled,
    false,
    lockedReferenceImageIds
  );
  referenceSyncCache.set(scene, { images, options, lockedReferenceImageIds });
}
