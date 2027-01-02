import type { Container } from 'pixi.js';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { decorationTransformsBetween } from '../../lib/editor/decorationEdits';
import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import { replaceContainerChildrenChunked, sameChildOrder } from '../../lib/stage/characterStageHelpers';
import { REFERENCE_IMAGE_LAYER_PREFIX } from '../../types/referenceImage';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import { releaseDragBatch } from './dragBatch';
import type { StageSceneState } from './types';

export interface OrderCache {
  decorations: readonly DecorationLayer[];
  roleLayerOrder: readonly string[];
  requestedOrder?: readonly string[];
  referenceImageCount: number;
}

export const orderCache = new WeakMap<StageSceneState, OrderCache>();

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

export function syncDisguiseChildOrder(scene: StageSceneState, role: RoleDocument, layerOrder?: readonly string[]): void {
  const roleLayerOrder = role.layerOrder;
  const cached = orderCache.get(scene);
  const requestedLayerOrder = layerOrder?.length ? layerOrder : undefined;
  const referenceImageCount = scene.referenceImageDisplays?.size ?? 0;
  if (
    cached &&
    cached.referenceImageCount === referenceImageCount &&
    (cached.roleLayerOrder === roleLayerOrder ||
      (cached.roleLayerOrder.length === roleLayerOrder.length && cached.roleLayerOrder.every((id, index) => id === roleLayerOrder[index]))) &&
    (cached.requestedOrder === requestedLayerOrder ||
      (cached.requestedOrder &&
        requestedLayerOrder &&
        cached.requestedOrder.length === requestedLayerOrder.length &&
        cached.requestedOrder.every((id, index) => id === requestedLayerOrder[index]))) &&
    (cached.decorations === role.decorations ||
      decorationTransformsBetween(cached.decorations, role.decorations) ||
      (cached.decorations.length === role.decorations.length && cached.decorations.every((deco, index) => deco.id === role.decorations[index].id)))
  ) {
    cached.decorations = role.decorations;
    cached.roleLayerOrder = roleLayerOrder;
    cached.requestedOrder = requestedLayerOrder;
    return;
  }
  if (!isDecorationDisplaySyncCurrent(scene, role) && !decorationIdsMatchLookup(scene, role)) return;

  releaseDragBatch(scene);
  const requestedOrder = requestedLayerOrder ?? layerIdsForRole(role).reverse();
  const roleContainer = (id: string) => (id === HEAD_LAYER_ID ? scene.headLayerClip : scene.decoDisplays.get(id)?.container);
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
    decorations: role.decorations,
    roleLayerOrder,
    requestedOrder: requestedLayerOrder,
    referenceImageCount
  });
  if (sameChildOrder(scene.lastDisguiseChildOrder, fullOrder)) return;
  if (!tryMoveSingleChild(scene.disguiseRoot, fullOrder) && !tryInsertSingleChild(scene.disguiseRoot, fullOrder)) {
    replaceContainerChildrenChunked(scene.disguiseRoot, fullOrder);
  }
  scene.lastDisguiseChildOrder = fullOrder;
  scene.decorationHitIndex = null;
}
