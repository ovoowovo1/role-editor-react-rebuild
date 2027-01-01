import { Container, Sprite, Texture } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import { createDecorationVisual as createWorkspaceDecorationVisual } from '../../components/character-stage/pixiVisuals';
import { gafSources } from '../../data/gafManifest';
import { makeDecorationLayer } from '../../test/roleFixtures';
import { GafMovieClip } from '../runtime/gafMovieClip';
import { decorationRuntimeManifest } from '../runtime/gafRuntimeManifest';
import { applyDecorationVisualTransform, createDecorationVisual as createSharedDecorationVisual } from './decorationVisual';

describe('shared decoration visual factory', () => {
  it('is the same factory exported by the interactive workspace', () => {
    expect(createWorkspaceDecorationVisual).toBe(createSharedDecorationVisual);
  });

  it('applies the canonical display transform', () => {
    const visual = new Container();
    applyDecorationVisualTransform(
      visual,
      makeDecorationLayer('deco', {
        x: 12,
        y: -8,
        rotation: 90,
        scaleX: 2,
        scaleY: -3,
        opacity: 2,
        visible: false
      })
    );

    expect(visual.position).toMatchObject({ x: 12, y: -8 });
    expect(visual.rotation).toBe(Math.PI / 2);
    expect(visual.scale).toMatchObject({ x: 2, y: -3 });
    expect(visual.alpha).toBe(1);
    expect(visual.visible).toBe(false);
  });

  it('renders frame-one sprites directly while preserving atlas transforms and ownership', () => {
    const manifest = decorationRuntimeManifest!;
    const linkage = 'third_xmas_deco_05';
    const deco = makeDecorationLayer('multi-piece', {
      assetId: `deco-${linkage}`,
      code: linkage,
      x: 12,
      y: -8,
      scaleX: -1.2,
      scaleY: 2,
      rotation: 27,
      opacity: 0.6
    });
    const atlas = Texture.fromBuffer(new Uint8Array(2048 * 2048 * 4), 2048, 2048);
    const from = vi.spyOn(Texture, 'from').mockReturnValue(atlas);
    const legacy = new GafMovieClip(new Set(), {
      kind: 'timeline',
      manifest,
      timelineId: manifest.timelinesByLinkage[linkage],
      textureUrl: gafSources.decorationsTexture,
      timelineScale: manifest.timelineScale,
      frameOneDisplayList: true
    });
    const first = createSharedDecorationVisual(deco, new Set())!;
    const second = createSharedDecorationVisual(deco, new Set())!;
    const missing = createSharedDecorationVisual(deco, new Set([gafSources.decorationsTexture]))!;
    try {
      expect(missing.children).toHaveLength(0);
      expect(first.children).toHaveLength(3);
      expect(first.children.every(child => child instanceof Sprite)).toBe(true);
      for (const [index, child] of first.children.entries()) {
        const sprite = child as Sprite;
        const reference = legacy.children[index] as Sprite;
        sprite.transform.updateLocalTransform();
        reference.transform.updateLocalTransform();
        expect(sprite.localTransform).toEqual(reference.localTransform);
        expect(sprite.alpha).toBe(reference.alpha);
        expect(sprite.texture.frame).toEqual(reference.texture.frame);
        expect(sprite.texture).not.toBe((second.children[index] as Sprite).texture);
      }
      first.destroy({ children: true, texture: true, baseTexture: false });
      expect(second.children.every(child => !(child as Sprite).texture.destroyed)).toBe(true);
      expect(atlas.baseTexture.destroyed).toBe(false);
    } finally {
      for (const visual of [legacy, first, second, missing]) {
        if (!visual.destroyed) visual.destroy({ children: true, texture: true, baseTexture: false });
      }
      from.mockRestore();
      atlas.destroy(true);
    }
  });
});
