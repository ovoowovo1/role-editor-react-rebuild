import { BaseTexture, Container, Rectangle, Sprite, Texture } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import {
  ALPHA_HIT_THRESHOLD,
  extractContainerSpriteShapes,
  sampleShapesAlphaAt,
  type AlphaSampler
} from './atlasAlphaMap';

function makeSprite(frame: Rectangle): { sprite: Sprite; baseTexture: BaseTexture } {
  const baseTexture = new BaseTexture();
  const texture = new Texture(baseTexture, frame);
  const sprite = new Sprite(texture);
  return { sprite, baseTexture };
}

describe('atlasAlphaMap', () => {
  it('distinguishes opaque vs transparent pixels in an L-shape and hollow ring', () => {
    const root = new Container();
    const { sprite } = makeSprite(new Rectangle(10, 20, 40, 40));
    sprite.anchor.set(0.5, 0.5); // maps local [-20..20, -20..20] -> atlas [10..50, 20..60]
    root.addChild(sprite);

    const shapes = extractContainerSpriteShapes(root);
    expect(shapes).toHaveLength(1);

    // L-shape in atlas region (10..50, 20..60): left bar x in [10..20) or bottom bar y in [50..60).
    const lShapeSampler: AlphaSampler = (_bt, x, y) => {
      const lx = x - 10;
      const ly = y - 20;
      if (lx < 0 || lx >= 40 || ly < 0 || ly >= 40) return 0;
      return lx < 10 || ly >= 30 ? 255 : 0;
    };

    // Top-left bar -> opaque
    expect(sampleShapesAlphaAt(shapes, -15, -15, lShapeSampler)).toBe(255);
    // Bottom-right bar -> opaque
    expect(sampleShapesAlphaAt(shapes, 15, 15, lShapeSampler)).toBe(255);
    // Upper-right transparent cutout inside bounding box -> transparent
    expect(sampleShapesAlphaAt(shapes, 10, -10, lShapeSampler)).toBe(0);

    // Hollow ring centered at (30, 40) with outer radius 18, inner radius 10
    const ringSampler: AlphaSampler = (_bt, x, y) => {
      const d = Math.hypot(x - 30, y - 40);
      return d <= 18 && d >= 10 ? 255 : 0;
    };
    expect(sampleShapesAlphaAt(shapes, 0, 0, ringSampler)).toBe(0);
    expect(sampleShapesAlphaAt(shapes, 14, 0, ringSampler)).toBe(255);
  });

  it('inverts rotated, scaled, and horizontally flipped nested sprites accurately', () => {
    const root = new Container();
    const nested = new Container();
    nested.position.set(10, -5);
    nested.rotation = Math.PI / 2;
    nested.scale.set(-2, 1);

    const { sprite } = makeSprite(new Rectangle(0, 0, 20, 10));
    sprite.anchor.set(0.5, 0.5);
    nested.addChild(sprite);
    root.addChild(nested);

    const shapes = extractContainerSpriteShapes(root);
    expect(shapes).toHaveLength(1);

    // Only right half of the unflipped frame (fx in [10..20)) is opaque.
    const rightHalfSampler: AlphaSampler = (_bt, x, y) => {
      if (x < 0 || x >= 20 || y < 0 || y >= 10) return 0;
      return x >= 10 ? 255 : 0;
    };

    // Sprite local (+5, 0) -> after scale (-2, 1) is (-10, 0) -> after +90deg rotation is (0, -10) -> + (10, -5) = (10, -15)
    expect(sampleShapesAlphaAt(shapes, 10, -15, rightHalfSampler)).toBe(255);
    // Sprite local (-5, 0) -> maps to (10, +5) -> transparent left half
    expect(sampleShapesAlphaAt(shapes, 10, 5, rightHalfSampler)).toBe(0);
  });

  it('skips hidden or zero-alpha children and multiplies ancestor alpha', () => {
    const root = new Container();
    const hiddenGroup = new Container();
    hiddenGroup.visible = false;
    const { sprite: hiddenSprite } = makeSprite(new Rectangle(0, 0, 20, 20));
    hiddenGroup.addChild(hiddenSprite);

    const faintGroup = new Container();
    faintGroup.alpha = 0.5;
    const { sprite: faintSprite } = makeSprite(new Rectangle(0, 0, 20, 20));
    faintSprite.alpha = 0.5;
    faintGroup.addChild(faintSprite);

    root.addChild(hiddenGroup, faintGroup);

    const shapes = extractContainerSpriteShapes(root);
    expect(shapes).toHaveLength(1);
    expect(shapes[0].alpha).toBeCloseTo(0.25);

    const solidSampler: AlphaSampler = () => 200;
    const sampled = sampleShapesAlphaAt(shapes, 5, 5, solidSampler);
    expect(sampled).toBeCloseTo(50);
    expect(sampled!).toBeGreaterThanOrEqual(ALPHA_HIT_THRESHOLD);
  });
});
