import { decorationTransformsBetween } from '../../lib/editor/decorationEdits';
import { Container } from 'pixi.js';
import { createDecoSelectionGlowFilter } from '../../lib/stage/decoSelectionFilter';
import { decorationDisplayKey } from '../../lib/stage/characterStageHelpers';
import type { RemotePeerPresence } from '../../types/collab';
import type { DecorationLayer } from '../../types/role';
import { applyDecorationDisplayTransform, createDecorationVisual } from './pixiVisuals';
import type { StageSceneState } from './types';

export function peerColor(color: string): number {
  const hex = color.trim().replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(hex) ? Number.parseInt(hex, 16) : 0x38bdf8;
}

interface GlowGroup {
  color: number;
  root: Container;
  filter: ReturnType<typeof createDecoSelectionGlowFilter>;
  visuals: Map<string, { key: string; visual: Container }>;
}

export function createPeerGlowLayer() {
  const root = new Container();
  root.eventMode = 'none';
  root.sortableChildren = true;
  return { root, byId: new Map<string, Container[]>(), groups: new Map<string, GlowGroup>() };
}

function removeGroup(layer: ReturnType<typeof createPeerGlowLayer>, key: string, group: GlowGroup) {
  group.root.filters = null;
  group.filter.destroy();
  group.root.destroy({ children: true });
  layer.groups.delete(key);
}

const glowInputs = new WeakMap<
  StageSceneState,
  {
    decorations: NonNullable<StageSceneState['displaySync']>['decorations'];
    selected: readonly string[];
    peers: readonly RemotePeerPresence[];
  }
>();

function sameIds(left: readonly string[], right: readonly string[]) {
  return left === right || (left.length === right.length && left.every((id, i) => id === right[i]));
}

function sameGlowSelection(left: RemotePeerPresence, right: RemotePeerPresence) {
  if (left.clientId !== right.clientId || left.color !== right.color) return false;
  if (left.dragPreview?.items === right.dragPreview?.items) {
    return !!left.dragPreview || sameIds(left.selectedIds, right.selectedIds);
  }
  const ids = (peer: RemotePeerPresence) => peer.dragPreview?.items.map(item => item.id) ?? peer.selectedIds;
  return sameIds(ids(left), ids(right));
}

function isGlowVisible(deco: DecorationLayer) {
  return !(deco.visible === false || deco.opacity <= 0);
}

export function clearPeerGlows(scene: StageSceneState) {
  const layer = scene.peerGlowLayer;
  if (!layer) return;
  glowInputs.delete(scene);
  layer.byId.clear();
  for (const [key, group] of layer.groups) removeGroup(layer, key, group);
}

export function syncPeerGlows(scene: StageSceneState, peers: readonly RemotePeerPresence[], selected: readonly string[]): void {
  const layer = scene.peerGlowLayer;
  if (!layer) return;
  if (!peers.length) {
    clearPeerGlows(scene);
    return;
  }
  const decorations = scene.displaySync?.decorations;
  const previous = glowInputs.get(scene);
  if (decorations) glowInputs.set(scene, { decorations, selected, peers });
  if (
    previous &&
    decorations &&
    sameIds(previous.selected, selected) &&
    previous.peers.length === peers.length &&
    previous.peers.every((peer, i) => sameGlowSelection(peer, peers[i]))
  ) {
    if (previous.decorations === decorations) return;
    const changes = decorationTransformsBetween(previous.decorations, decorations);
    // Point-edit history also tracks visibility, opacity and asset edits.
    // These may add/remove a glow or replace its silhouette, not simply
    // transform an existing visual. Fall back to the normal reconciliation.
    if (
      changes &&
      changes.every(index => {
        const before = previous.decorations[index];
        const after = decorations[index];
        return isGlowVisible(before) === isGlowVisible(after) && before.assetId === after.assetId && before.code === after.code;
      })
    ) {
      for (const index of changes) {
        const deco = decorations[index];
        const dimensions = scene.remoteTransformPositions?.get(deco.id);
        for (const visual of layer.byId.get(deco.id) ?? []) {
          applyDecorationDisplayTransform(visual, dimensions ? { ...deco, ...dimensions } : deco);
          const display = scene.decoDisplays.get(deco.id);
          if (display) visual.position.copyFrom(display.container.position);
        }
      }
      return;
    }
  }
  layer.byId.clear();
  const depth = new Map(selected.map(id => [id, 1]));
  // Share a filter pass across all decorations of a peer at the same overlap depth.
  const desired = new Map<string, { color: number; rank: number; items: Map<string, DecorationLayer> }>();
  for (const peer of [...peers].sort((a, b) => a.clientId - b.clientId)) {
    const ids = peer.dragPreview?.items.map(item => item.id) ?? peer.selectedIds;
    for (const id of new Set(ids)) {
      const deco = scene.decorationsById.get(id);
      if (!deco || !isGlowVisible(deco)) continue;
      const rank = depth.get(id) ?? 0;
      depth.set(id, rank + 1);
      const key = peer.clientId + ':' + rank;
      let entry = desired.get(key);
      if (!entry) {
        entry = { color: peerColor(peer.color), rank, items: new Map() };
        desired.set(key, entry);
      }
      entry.items.set(id, deco);
    }
  }
  for (const [key, group] of layer.groups) {
    if (!desired.has(key)) removeGroup(layer, key, group);
  }
  for (const [key, { color, rank, items }] of desired) {
    let group = layer.groups.get(key);
    if (!group) {
      const root = new Container();
      root.eventMode = 'none';
      root.zIndex = -rank;
      const filter = createDecoSelectionGlowFilter({ knockout: true, color, distance: 4 + 3 * rank });
      root.filters = [filter];
      layer.root.addChild(root);
      group = { root, filter, color, visuals: new Map() };
      layer.groups.set(key, group);
    }
    if (group.color !== color) {
      group.filter.color = color;
      group.color = color;
    }
    for (const [id, cached] of group.visuals) {
      const deco = items.get(id);
      if (deco && cached.key === decorationDisplayKey(deco)) continue;
      cached.visual.destroy({ children: true });
      group.visuals.delete(id);
    }
    for (const [id, deco] of items) {
      let cached = group.visuals.get(id);
      if (!cached) {
        const visual = createDecorationVisual(deco, scene.failedTextures);
        if (!visual) continue;
        visual.eventMode = 'none';
        group.root.addChild(visual);
        cached = { key: decorationDisplayKey(deco), visual };
        group.visuals.set(id, cached);
      }
      const dimensions = scene.remoteTransformPositions?.get(id);
      applyDecorationDisplayTransform(cached.visual, dimensions ? { ...deco, ...dimensions } : deco);
      const visuals = layer.byId.get(id);
      if (visuals) visuals.push(cached.visual);
      else layer.byId.set(id, [cached.visual]);
    }
  }
  alignPeerGlows(scene);
}

// Read the actual Pixi position so local and remote drags both move the outline.
export function alignPeerGlows(scene: StageSceneState, ids?: readonly string[]): void {
  if (!scene.peerGlowLayer) return;
  if (ids) {
    for (const id of ids) {
      const display = scene.decoDisplays.get(id);
      const visuals = scene.peerGlowLayer.byId.get(id);
      if (display && visuals) for (const visual of visuals) visual.position.copyFrom(display.container.position);
    }
    return;
  }
  for (const group of scene.peerGlowLayer.groups.values()) {
    for (const [id, { visual }] of group.visuals) {
      const display = scene.decoDisplays.get(id);
      if (display) visual.position.copyFrom(display.container.position);
    }
  }
}
