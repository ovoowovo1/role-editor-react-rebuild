import { decorationTransformsBetween, layerIndex } from '../../lib/editor/decorationEdits';
import { releaseDragBatch } from './dragBatch';
import { Container } from 'pixi.js';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { REFERENCE_IMAGE_LAYER_PREFIX } from '../../types/referenceImage';
import {
  decorationDisplayKey,
  decorationTransformKey,
  replaceContainerChildrenChunked,
  sameChildOrder
} from '../../lib/stage/characterStageHelpers';
import {
  applyDecorationDisplayTransform,
  createDisguiseEntryDisplay
} from './pixiVisuals';
import type { StageSceneState } from './types';
import {
  hideHoverHighlight,
  syncHeadLayerSelection,
  syncHoverHighlight,
  syncSelectionDragController
} from './selectionControllerSync';
import { syncReferenceImageDisplayRecords } from './referenceImageVisuals';
import { flushTranslations, buildDecorationHitIndex, type DecorationHitIndex } from './decorationHitIndex';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import type { ReferenceImageOptions } from './types';

interface OrderCache {
  decorations: readonly DecorationLayer[];
  roleLayerOrder: readonly string[];
  requestedOrder?: readonly string[];
  referenceImageCount: number;
}
const referenceSyncCache = new WeakMap<StageSceneState, {
  images: readonly ReferenceImageLayer[];
  options: ReferenceImageOptions;
  lockedReferenceImageIds?: ReadonlySet<string>;
}>();
const interactionLockCache = new WeakMap<StageSceneState, ReadonlySet<string> | undefined>();
const orderCache = new WeakMap<StageSceneState, OrderCache>();
const hitIndexSources = new WeakMap<DecorationHitIndex, readonly DecorationLayer[]>();
// Preview writers may replace entries in the same pending map.
const committedIndexOffsets = new WeakSet<{ x: number; y: number }>();
const MAX_INDEX_TRANSLATIONS = 16;

/** Keep the full rebuild for any order not achievable with exactly one move. */
function tryMoveSingleChild(root: Container, wanted: readonly Container[]): boolean {
  const current = root.children;
  if (current.length !== wanted.length) return false;
  let first = 0;
  while (first < current.length && current[first] === wanted[first]) first++;
  if (first === current.length) return true;

  let last = current.length - 1;
  while (last > first && current[last] === wanted[last]) last--;
  if (last === first) return false;

  // Removing the first item and inserting it at the end of the changed
  // interval shifts the remaining items left exactly one position.
  if (current[first] === wanted[last]) {
    let index = first;
    while (index < last && current[index + 1] === wanted[index]) index++;
    if (index === last) {
      root.setChildIndex(current[first], last);
      return true;
    }
  }
  if (current[last] === wanted[first]) {
    let index = first + 1;
    while (index <= last && current[index - 1] === wanted[index]) index++;
    if (index > last) {
      root.setChildIndex(current[last], first);
      return true;
    }
  }
  return false;
}

function tryInsertSingleChild(root: Container, wanted: readonly Container[]): boolean {
  const current = root.children;
  if (wanted.length !== current.length + 1) return false;
  let insertAt = 0;
  while (insertAt < current.length && current[insertAt] === wanted[insertAt]) insertAt += 1;
  for (let index = insertAt; index < current.length; index += 1) {
    if (current[index] !== wanted[index + 1]) return false;
  }
  root.addChildAt(wanted[insertAt], insertAt);
  return true;
}

function decorationIdsMatchLookup(scene: StageSceneState, role: RoleDocument): boolean {
  if (role.decorations.length !== scene.decorationsById.size) return false;
  for (const deco of role.decorations) {
    if (!scene.decorationsById.has(deco.id)) return false;
  }
  return true;
}

/** True once the display lookup has received the current role references. */
export function isDecorationDisplaySyncCurrent(scene: StageSceneState, role: RoleDocument): boolean {
  // Role updates replace the decorations array; the display pass records the
  // exact array it synchronized, so selection changes need no layer walk.
  return scene.displaySync?.decorations === role.decorations;
}

export function syncDisguiseChildOrder(
  scene: StageSceneState,
  role: RoleDocument,
  layerOrder?: readonly string[]
): void {
  const roleLayerOrder = role.layerOrder;
  const cached = orderCache.get(scene);
  const requestedLayerOrder = layerOrder?.length ? layerOrder : undefined;
  const referenceImageCount = scene.referenceImageDisplays?.size ?? 0;
  if (cached &&
    cached.referenceImageCount === referenceImageCount &&
    (cached.roleLayerOrder === roleLayerOrder ||
      (cached.roleLayerOrder.length === roleLayerOrder.length &&
        cached.roleLayerOrder.every((id, index) => id === roleLayerOrder[index]))) &&
    (cached.requestedOrder === requestedLayerOrder ||
      (cached.requestedOrder && requestedLayerOrder &&
        cached.requestedOrder.length === requestedLayerOrder.length &&
        cached.requestedOrder.every((id, index) => id === requestedLayerOrder[index]))) &&
    (cached.decorations === role.decorations || decorationTransformsBetween(cached.decorations, role.decorations) ||
      (cached.decorations.length === role.decorations.length &&
        cached.decorations.every((deco, index) => deco.id === role.decorations[index].id)))) {
    cached.decorations = role.decorations;
    cached.roleLayerOrder = roleLayerOrder;
    cached.requestedOrder = requestedLayerOrder;
    return;
  }
  // A large role update may defer display synchronization. Keep the existing
  // children until that update refreshes the lookup, otherwise ordering the
  // new IDs against old display records would temporarily blank the stage.
  if (!isDecorationDisplaySyncCurrent(scene, role) && !decorationIdsMatchLookup(scene, role)) return;

  releaseDragBatch(scene);
  const requestedOrder = requestedLayerOrder ?? layerIdsForRole(role).reverse();
  const roleContainer = (id: string) => id === HEAD_LAYER_ID
    ? scene.headLayerClip
    : scene.decoDisplays.get(id)?.container;
  const imageContainers = new Map<string, Container>();
  for (const [id, record] of scene.referenceImageDisplays?.entries?.() ?? []) imageContainers.set(`${REFERENCE_IMAGE_LAYER_PREFIX}${id}`, record.container);
  const orderedChildren: Container[] = [];
  const added = new Set<Container>();
  let placedRoleChildren = 0;
  let placedImages = 0;
  for (const token of requestedOrder) {
    const roleChild = roleContainer(token);
    const child = roleChild ?? imageContainers.get(token);
    if (!child || added.has(child)) continue;
    orderedChildren.push(child);
    added.add(child);
    if (roleChild) placedRoleChildren++;
    else placedImages++;
  }
  // Canonical order was already walked if there was no explicit order. If
  // there was, only repair genuinely incomplete orders (including the head).
  if (requestedLayerOrder && placedRoleChildren < scene.decoDisplays.size + 1) {
    for (const token of layerIdsForRole(role).reverse()) {
      const child = roleContainer(token);
      if (child && !added.has(child)) {
        orderedChildren.push(child);
        added.add(child);
      }
    }
  }
  if (placedImages < imageContainers.size) {
    for (const child of imageContainers.values()) {
      if (!added.has(child)) {
        orderedChildren.push(child);
        added.add(child);
      }
    }
  }

  // Selection/brush/head visuals are permanent overlays. They intentionally
  // render above the role children while the original deco containers keep
  // their role-defined z-order.
  const fullOrder = orderedChildren.concat(
    scene.peerGlowLayer ? [scene.peerGlowLayer.root] : [],
    scene.hoverHighlightOverlay ? [scene.hoverHighlightOverlay] : [],
    scene.selectionDragController ? [scene.selectionDragController] : [],
    scene.dragPreviewContainer && !scene.dragPreviewContainer.destroyed ? [scene.dragPreviewContainer] : [],
    scene.brushFillOverlay ? [scene.brushFillOverlay] : [],
    scene.pinOutlineOverlay ? [scene.pinOutlineOverlay] : [],
    scene.marqueeSelectionGraphic ? [scene.marqueeSelectionGraphic] : [],
    scene.headLayerSelectionOverlay ? [scene.headLayerSelectionOverlay] : []
  );
  scene.layerOrder = [...requestedOrder];
  orderCache.set(scene, {
    decorations: role.decorations, roleLayerOrder, requestedOrder: requestedLayerOrder, referenceImageCount
  });
  if (sameChildOrder(scene.lastDisguiseChildOrder, fullOrder)) return;
  if (!tryMoveSingleChild(scene.disguiseRoot, fullOrder) && !tryInsertSingleChild(scene.disguiseRoot, fullOrder)) {
    replaceContainerChildrenChunked(scene.disguiseRoot, fullOrder);
  }
  scene.lastDisguiseChildOrder = fullOrder;
  scene.decorationHitIndex = null;
}

export function setDecorationInteractionEnabled(
  scene: StageSceneState,
  enabled: boolean,
  lockedReferenceImageIds?: ReadonlySet<string>
): void {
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

export function ensureDecorationHitIndex(
  scene: StageSceneState,
  role: RoleDocument
): DecorationHitIndex {
  if (!scene.decorationHitIndex) {
    const effectiveOrder = scene.layerOrder.length ? scene.layerOrder : layerIdsForRole(role).reverse();
    const previews = scene.remoteDragPositions;
    const decorations = previews?.size ? role.decorations.map(layer => {
      const point = previews.get(layer.id);
      return point ? { ...layer, ...point, ...scene.remoteTransformPositions?.get(layer.id) } : layer;
    }) : role.decorations;
    scene.decorationHitIndex = buildDecorationHitIndex(
      decorations,
      scene.decoDisplays,
      effectiveOrder
    );
    if (!previews?.size) hitIndexSources.set(scene.decorationHitIndex, role.decorations);
  }
  flushTranslations(scene.decorationHitIndex);
  return scene.decorationHitIndex;
}

function selectedDecorationsFromLookup(
  decorationsById: Map<string, DecorationLayer>,
  selectedIds: readonly string[]
): DecorationLayer[] {
  return selectedIds
    .map((id) => decorationsById.get(id))
    .filter((deco): deco is DecorationLayer => Boolean(deco));
}

export function syncSelectionControllerForIds(
  scene: StageSceneState,
  selectedIds: readonly string[],
  hasActiveDrag = false,
  headGlowAlwaysOn = false
): void {
  syncHeadLayerSelection(scene, selectedIds, headGlowAlwaysOn);
  syncSelectionDragController(
    scene,
    selectedDecorationsFromLookup(scene.decorationsById, selectedIds),
    hasActiveDrag
  );
}

function queueHitIndexTranslations(
  scene: StageSceneState,
  role: RoleDocument,
  changes: ReadonlySet<number> | null,
  activeDragIds?: ReadonlySet<string> | null
): boolean {
  const hitIndex = scene.decorationHitIndex;
  const previous = scene.displaySync;
  if (!hitIndex || !previous || !changes?.size || changes.size > MAX_INDEX_TRANSLATIONS ||
      previous.pending.size || scene.dragBatch || activeDragIds?.size ||
      scene.remoteDragPositions?.size || scene.remoteTransformPositions?.size ||
      hitIndexSources.get(hitIndex) !== previous.decorations ||
      previous.decorations.length !== role.decorations.length ||
      orderCache.get(scene)?.roleLayerOrder !== role.layerOrder) return false;

  const queued = hitIndex.pending;
  if (queued?.size) {
    if (queued.size > MAX_INDEX_TRANSLATIONS) return false;
    for (const point of queued.values()) if (!committedIndexOffsets.has(point)) return false;
  }
  const offsets = new Map(queued);
  for (const index of changes) {
    const before = previous.decorations[index];
    const after = role.decorations[index];
    if (!before || !after || before.id !== after.id || before.code !== after.code || before.assetId !== after.assetId ||
        before.rotation !== after.rotation || before.scaleX !== after.scaleX || before.scaleY !== after.scaleY ||
        before.opacity !== after.opacity || before.visible !== after.visible ||
        !Number.isFinite(after.x) || !Number.isFinite(after.y)) return false;
    const entry = hitIndex.entriesById.get(before.id);
    const display = scene.decoDisplays.get(before.id);
    const point = queued?.get(before.id);
    if (!entry || (point?.x ?? entry.tx) !== before.x || (point?.y ?? entry.ty) !== before.y ||
        display?.appliedDecoration !== before) return false;
    // Keep only the latest committed translation for each entry.
    const offset = { x: after.x, y: after.y };
    offsets.set(after.id, offset);
    if (offsets.size > MAX_INDEX_TRANSLATIONS) return false;
    committedIndexOffsets.add(offset);
  }
  hitIndex.pending = offsets;
  hitIndexSources.set(hitIndex, role.decorations);
  return true;
}

export function syncDecorationDisplayRecords(
  scene: StageSceneState,
  role: RoleDocument,
  activeDragIds?: ReadonlySet<string> | null
): void {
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
      const container = createDisguiseEntryDisplay(
        deco,
        scene.failedTextures
      );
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
    // Active drag items own their imperative position until the commit has
    // produced a current role reference; the next display sync then applies
    // the committed transform.
    if (isActiveDragItem) pending.add(deco.id);
    else record.appliedDecoration = deco;
  }

  if (membershipChanged) {
    const ids = new Set(role.decorations.map((deco) => deco.id));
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

export function resolveHoveredDecoration(
  scene: StageSceneState,
  id: string,
  fallbackDecorations?: readonly DecorationLayer[]
): DecorationLayer | null {
  const hoverDeco =
    scene.decorationsById?.get(id) ??
    fallbackDecorations?.find((deco) => deco.id === id) ??
    null;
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
  if (
    previous?.images === images &&
    previous.options === options &&
    previous.lockedReferenceImageIds === lockedReferenceImageIds
  ) return;
  releaseDragBatch(scene);
  if (!previous || previous.images.length !== images.length || images.some((image) =>
    scene.referenceImageDisplays.get(image.id)?.displayKey !== image.src)) {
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
