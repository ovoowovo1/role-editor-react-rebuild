import { Container } from 'pixi.js';
import type { DecorationLayer } from '../../types/role';
import { createDecorationVisual } from '../../lib/stage/decorationVisual';
import { applyDisplayTransform } from '../../lib/stage/actorVisuals';
import { displayTransformPatchForDecoration } from '../../lib/stage/characterStageHelpers';

export { applyDisplayTransform, createDecorationVisual };

export function createDisguiseEntryDisplay(
  deco: DecorationLayer,
  failedTextures: Set<string>
): Container | null {
  const wrapper = createDecorationVisual(deco, failedTextures);
  if (!wrapper) return null;
  // Stage-level spatial hit-testing handles decoration clicks in O(1),
  // so individual decoration containers stay non-interactive to avoid
  // O(N) Pixi EventSystem traversal on pointermove.
  wrapper.eventMode = 'none';
  return wrapper;
}

export function applyDecorationDisplayTransform(wrapper: Container, deco: DecorationLayer): void {
  applyDisplayTransform(wrapper, displayTransformPatchForDecoration(deco));
}
