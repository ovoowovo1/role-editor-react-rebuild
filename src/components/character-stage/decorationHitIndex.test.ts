import { BaseTexture, Container, Rectangle, Sprite, Texture } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationLayer } from '../../types/role';
import type { AlphaSampler } from './atlasAlphaMap';
import type { DecoDisplayRecord } from './types';
import {
  flushTranslations,
  buildDecorationHitIndex,
  createHeadOccluder,
  hitTestDecorationAt,
  hitTestDecorationsInRect
} from './decorationHitIndex';

function makeDeco(overrides: Partial<DecorationLayer> & { id: string }): DecorationLayer {
  return {
    code: 'deco_1',
    assetId: 'deco_1',
    name: overrides.id,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    visible: true,
    opacity: 1,
    ...overrides
  };
}

function makeRecord(bounds: Rectangle): DecoDisplayRecord {
  const container = new Container();
  container.getLocalBounds = () => bounds;
  return {
    container,
    displayKey: 'key',
    transformKey: 'tkey'
  };
}

function makeSpriteRecord(
  baseTexture: BaseTexture,
  frame: Rectangle,
  displayKey: string
): DecoDisplayRecord {
  const container = new Container();
  const sprite = new Sprite(new Texture(baseTexture, frame));
  sprite.anchor.set(0.5, 0.5);
  container.addChild(sprite);
  return {
    container,
    displayKey,
    transformKey: 'tkey'
  };
}

describe('decorationHitIndex', () => {
  it('picks the topmost visible decoration according to layer order', () => {
    const bottom = makeDeco({ id: 'bottom', x: 0, y: 0 });
    const top = makeDeco({ id: 'top', x: 5, y: 5 });
    const hidden = makeDeco({ id: 'hidden', x: 5, y: 5, visible: false });
    const transparent = makeDeco({ id: 'transparent', x: 5, y: 5, opacity: 0 });
    const undefinedVisible = { ...makeDeco({ id: 'undef-vis', x: 50, y: 50 }), visible: undefined as unknown as boolean };

    const displays = new Map<string, DecoDisplayRecord>([
      ['bottom', makeRecord(new Rectangle(-20, -20, 40, 40))],
      ['top', makeRecord(new Rectangle(-20, -20, 40, 40))],
      ['hidden', makeRecord(new Rectangle(-20, -20, 40, 40))],
      ['transparent', makeRecord(new Rectangle(-20, -20, 40, 40))],
      ['undef-vis', makeRecord(new Rectangle(-10, -10, 20, 20))]
    ]);

    const index = buildDecorationHitIndex(
      [hidden, transparent, top, bottom, undefinedVisible],
      displays,
      ['bottom', 'top', 'transparent', 'hidden', 'undef-vis']
    );

    expect(hitTestDecorationAt(index, 0, 0)).toBe('top');
    expect(hitTestDecorationAt(index, -18, -18)).toBe('bottom');
    expect(hitTestDecorationAt(index, 50, 50)).toBe('undef-vis');
    expect(hitTestDecorationAt(index, 100, 100)).toBeNull();
  });

  it('respects rotation and scale when testing oriented bounds', () => {
    const rotated = makeDeco({
      id: 'rotated',
      x: 100,
      y: 100,
      scaleX: 2,
      scaleY: 0.5,
      rotation: 45
    });
    const displays = new Map<string, DecoDisplayRecord>([
      ['rotated', makeRecord(new Rectangle(-20, -10, 40, 20))]
    ]);

    const index = buildDecorationHitIndex([rotated], displays);

    expect(hitTestDecorationAt(index, 100, 100)).toBe('rotated');
    expect(hitTestDecorationAt(index, 120, 120)).toBe('rotated');
    expect(hitTestDecorationAt(index, 130, 100)).toBeNull();
  });

  it('passes through transparent pixels of an upper deco to hit the visible lower deco', () => {
    const atlas = new BaseTexture();
    const upper = makeDeco({ id: 'upper-ring', x: 0, y: 0 });
    const lower = makeDeco({ id: 'lower-dot', x: 0, y: 0 });

    // upper-ring frame [0..40, 0..40]: hollow ring (outer r=18, inner r=10)
    // lower-dot frame [50..70, 0..20]: solid circle at center (r=8)
    const displays = new Map<string, DecoDisplayRecord>([
      ['upper-ring', makeSpriteRecord(atlas, new Rectangle(0, 0, 40, 40), 'ring')],
      ['lower-dot', makeSpriteRecord(atlas, new Rectangle(50, 0, 20, 20), 'dot')]
    ]);

    const sampler: AlphaSampler = (_bt, x, y) => {
      if (x >= 0 && x < 40 && y >= 0 && y < 40) {
        const d = Math.hypot(x - 20, y - 20);
        return d <= 18 && d >= 10 ? 255 : 0;
      }
      if (x >= 50 && x < 70 && y >= 0 && y < 20) {
        const d = Math.hypot(x - 60, y - 10);
        return d <= 8 ? 255 : 0;
      }
      return 0;
    };

    const index = buildDecorationHitIndex([upper, lower], displays, ['lower-dot', 'upper-ring']);

    // Center (0, 0) is inside upper-ring's transparent hole -> hits lower-dot!
    expect(hitTestDecorationAt(index, 0, 0, { alphaSampler: sampler })).toBe('lower-dot');
    // On the ring itself (14, 0) -> hits upper-ring!
    expect(hitTestDecorationAt(index, 14, 0, { alphaSampler: sampler })).toBe('upper-ring');
    // Corner (18, 18) is outside the ring and dot -> null!
    expect(hitTestDecorationAt(index, 18, 18, { alphaSampler: sampler })).toBeNull();
  });

  it('uses tolerance fallback only when exact pixel is empty and never steals from opaque hits', () => {
    const atlas = new BaseTexture();
    const thinLine = makeDeco({ id: 'thin-line', x: 0, y: 0 });
    const background = makeDeco({ id: 'bg', x: 0, y: 20 });

    // thin-line: 2px horizontal strip at y=10 in [0..20, 0..20] (local y in [-1..1])
    // bg: solid 20x20 square in [30..50, 0..20]
    const displays = new Map<string, DecoDisplayRecord>([
      ['thin-line', makeSpriteRecord(atlas, new Rectangle(0, 0, 20, 20), 'thin')],
      ['bg', makeSpriteRecord(atlas, new Rectangle(30, 0, 20, 20), 'bg')]
    ]);

    const sampler: AlphaSampler = (_bt, x, y) => {
      if (x >= 0 && x < 20 && y >= 0 && y < 20) {
        return y >= 9 && y < 11 ? 255 : 0;
      }
      if (x >= 30 && x < 50 && y >= 0 && y < 20) {
        return 255;
      }
      return 0;
    };

    const index = buildDecorationHitIndex([thinLine, background], displays, ['bg', 'thin-line']);

    // Clicking 3px above the thin line in empty space: exact miss, tolerance (4.5) hits thin-line.
    expect(hitTestDecorationAt(index, 0, -3, { alphaSampler: sampler })).toBeNull();
    expect(hitTestDecorationAt(index, 0, -3, { alphaSampler: sampler, toleranceRadius: 4.5 })).toBe('thin-line');

    // Clicking on bg at (0, 11) (within 11px of thin-line, directly on opaque bg) hits bg directly.
    expect(hitTestDecorationAt(index, 0, 11, { alphaSampler: sampler, toleranceRadius: 4.5 })).toBe('bg');
  });

  it('respects head layer occlusion for decos behind the head while allowing decos in front', () => {
    const atlas = new BaseTexture();
    const frontDeco = makeDeco({ id: 'front', x: 10, y: 0 });
    const backDeco = makeDeco({ id: 'back', x: 0, y: 0 });

    const displays = new Map<string, DecoDisplayRecord>([
      ['front', makeSpriteRecord(atlas, new Rectangle(0, 0, 10, 10), 'front')],
      ['back', makeSpriteRecord(atlas, new Rectangle(20, 0, 40, 40), 'back')]
    ]);

    const disguiseRoot = new Container();
    const headClip = new Container();
    const headSprite = new Sprite(new Texture(atlas, new Rectangle(70, 0, 20, 20)));
    headSprite.anchor.set(0.5, 0.5); // covers local [-10..10, -10..10]
    headClip.addChild(headSprite);
    disguiseRoot.addChild(headClip);

    const sampler: AlphaSampler = (_bt, x, y) => {
      // Head is a circle of radius 8 centered at (80, 10)
      if (x >= 70 && x < 90 && y >= 0 && y < 20) {
        return Math.hypot(x - 80, y - 10) <= 8 ? 255 : 0;
      }
      return 255;
    };

    const headOccluder = createHeadOccluder(headClip, disguiseRoot);
    expect(headOccluder).not.toBeNull();

    const index = buildDecorationHitIndex(
      [frontDeco, backDeco],
      displays,
      ['back', HEAD_LAYER_ID, 'front']
    );

    // (0, 0) is covered by opaque head -> backDeco is occluded!
    expect(hitTestDecorationAt(index, 0, 0, { headOccluder, alphaSampler: sampler, toleranceRadius: 4.5 })).toBeNull();
    // (15, 0) is outside the head -> backDeco is exposed and clickable!
    expect(hitTestDecorationAt(index, 15, 0, { headOccluder, alphaSampler: sampler })).toBe('back');
    // (7, 0) is on opaque head AND on frontDeco (in front of head) -> frontDeco hits!
    expect(hitTestDecorationAt(index, 7, 0, { headOccluder, alphaSampler: sampler })).toBe('front');
    // (8.5, 8.5) is inside head bounding box but outside head circle (transparent corner) -> backDeco hits!
    expect(hitTestDecorationAt(index, 8.5, 8.5, { headOccluder, alphaSampler: sampler })).toBe('back');
  });

  it('samples pixels accurately for flipped and rotated decorations', () => {
    const atlas = new BaseTexture();
    const flipped = makeDeco({ id: 'flipped', x: 0, y: 0, scaleX: -1, scaleY: 1, rotation: 90 });
    const displays = new Map<string, DecoDisplayRecord>([
      ['flipped', makeSpriteRecord(atlas, new Rectangle(0, 0, 20, 10), 'half')]
    ]);

    // Only right half of unflipped sprite (atlas x in [10..20)) is opaque
    const sampler: AlphaSampler = (_bt, x, y) => (x >= 10 && x < 20 && y >= 0 && y < 10 ? 255 : 0);
    const index = buildDecorationHitIndex([flipped], displays);

    // Unflipped local (+5, 0) -> scaleX -1 -> (-5, 0) -> rot +90deg -> (0, -5)
    expect(hitTestDecorationAt(index, 0, -5, { alphaSampler: sampler })).toBe('flipped');
    // Opposite side (0, +5) maps to transparent left half
    expect(hitTestDecorationAt(index, 0, 5, { alphaSampler: sampler })).toBeNull();
  });

  it('builds and queries 10,000 decorations quickly', () => {
    const decorations: DecorationLayer[] = [];
    const displays = new Map<string, DecoDisplayRecord>();
    const bounds = new Rectangle(-8, -8, 16, 16);

    for (let i = 0; i < 10000; i += 1) {
      const id = `deco_${i}`;
      const col = i % 100;
      const row = Math.floor(i / 100);
      decorations.push(makeDeco({ id, x: col * 10 - 500, y: row * 10 - 500 }));
      displays.set(id, makeRecord(bounds));
    }

    const startBuild = performance.now();
    const index = buildDecorationHitIndex(decorations, displays);
    const buildMs = performance.now() - startBuild;

    const startQuery = performance.now();
    let hit: string | null = null;
    for (let i = 0; i < 1000; i += 1) {
      hit = hitTestDecorationAt(index, 0, 0);
    }
    const queryMs = performance.now() - startQuery;

    expect(hit).toBeTruthy();
    expect(buildMs).toBeLessThan(500);
    expect(queryMs).toBeLessThan(50);
  });

  it('finds all decorations intersecting a marquee rectangle', () => {
    const a = makeDeco({ id: 'a', x: 0, y: 0 });
    const b = makeDeco({ id: 'b', x: 40, y: 40 });
    const c = makeDeco({ id: 'c', x: 200, y: 200 });
    const displays = new Map<string, DecoDisplayRecord>([
      ['a', makeRecord(new Rectangle(-10, -10, 20, 20))],
      ['b', makeRecord(new Rectangle(-10, -10, 20, 20))],
      ['c', makeRecord(new Rectangle(-10, -10, 20, 20))]
    ]);
    const index = buildDecorationHitIndex([c, b, a], displays);
    expect(hitTestDecorationsInRect(index, -5, -5, 45, 45)).toEqual(['b', 'a']);
  });

  it('blocks lower decorations inside a selected decoration tight oriented bounds and glow padding while allowing upper and exposed decorations', () => {
    const atlas = new BaseTexture();
    const topAbove = makeDeco({ id: 'top-above', x: 0, y: 0 });
    const upperRing = makeDeco({ id: 'upper-ring', x: 0, y: 0 });
    const lowerWide = makeDeco({ id: 'lower-wide', x: 0, y: 0 });

    const displays = new Map<string, DecoDisplayRecord>([
      ['top-above', makeSpriteRecord(atlas, new Rectangle(0, 50, 10, 10), 'top-above')],
      ['upper-ring', makeSpriteRecord(atlas, new Rectangle(0, 0, 40, 40), 'ring')],
      ['lower-wide', makeSpriteRecord(atlas, new Rectangle(50, 0, 80, 40), 'wide')]
    ]);

    // upper-ring frame [0..40, 0..40]: hollow ring (outer r=18, inner r=10); local bounds [-20..20] without alpha map -> tight [-18..18] when sampled via custom sampler
    // lower-wide frame [50..130, 0..40]: solid [-40..40, -20..20]
    // top-above frame [0..10, 50..60]: solid [-5..5, -5..5]
    const sampler: AlphaSampler = (_bt, x, y) => {
      if (x >= 0 && x < 40 && y >= 0 && y < 40) {
        const d = Math.hypot(x - 20, y - 20);
        return d <= 18 && d >= 10 ? 255 : 0;
      }
      if (x >= 50 && x < 130 && y >= 0 && y < 40) return 255;
      if (x >= 0 && x < 10 && y >= 50 && y < 60) return 255;
      return 0;
    };

    // Case 1: Only upperRing + lowerWide (no topAbove)
    const indexTwo = buildDecorationHitIndex(
      [upperRing, lowerWide],
      displays,
      ['lower-wide', 'upper-ring']
    );

    // Unselected upperRing still passes through its transparent center (0, 0) to hit lowerWide
    expect(hitTestDecorationAt(indexTwo, 0, 0, { alphaSampler: sampler, selectedIds: [] })).toBe('lower-wide');

    // Selected upperRing blocks lowerWide inside its hollow center (0, 0)
    expect(
      hitTestDecorationAt(indexTwo, 0, 0, {
        alphaSampler: sampler,
        selectedIds: ['upper-ring'],
        selectedBoundsPadding: 4
      })
    ).toBe('upper-ring');

    // Selected upperRing also blocks lowerWide inside its +4px glow halo around opaque pixels (r=18 -> x=21)
    expect(
      hitTestDecorationAt(indexTwo, 21, 0, {
        alphaSampler: sampler,
        selectedIds: ['upper-ring'],
        selectedBoundsPadding: 4
      })
    ).toBe('upper-ring');

    // Empty corner of upperRing's rectangular AABB (18, 18) is outside opaque ring + 4px glow and not enclosed -> hits lowerWide
    expect(
      hitTestDecorationAt(indexTwo, 18, 18, {
        alphaSampler: sampler,
        selectedIds: ['upper-ring'],
        selectedBoundsPadding: 4
      })
    ).toBe('lower-wide');

    // Exposed lowerWide outside upperRing's bounds + 4px glow (x=30) remains clickable
    expect(
      hitTestDecorationAt(indexTwo, 30, 0, {
        alphaSampler: sampler,
        selectedIds: ['upper-ring'],
        selectedBoundsPadding: 4
      })
    ).toBe('lower-wide');

    // Case 2: Unselected topAbove ABOVE selected upperRing still wins at (0, 0)
    const indexThree = buildDecorationHitIndex(
      [topAbove, upperRing, lowerWide],
      displays,
      ['lower-wide', 'upper-ring', 'top-above']
    );
    expect(
      hitTestDecorationAt(indexThree, 0, 0, {
        alphaSampler: sampler,
        selectedIds: ['upper-ring'],
        selectedBoundsPadding: 4
      })
    ).toBe('top-above');

    // Case 3: Selected deco behind an opaque head does NOT intercept clicks on the head
    const disguiseRoot = new Container();
    const headClip = new Container();
    const headSprite = new Sprite(new Texture(atlas, new Rectangle(50, 0, 20, 20)));
    headSprite.anchor.set(0.5, 0.5);
    headClip.addChild(headSprite);
    disguiseRoot.addChild(headClip);
    const headOccluder = createHeadOccluder(headClip, disguiseRoot);
    const indexBehindHead = buildDecorationHitIndex(
      [upperRing],
      displays,
      ['upper-ring', HEAD_LAYER_ID]
    );
    expect(
      hitTestDecorationAt(indexBehindHead, 0, 0, {
        alphaSampler: sampler,
        headOccluder,
        selectedIds: ['upper-ring'],
        selectedBoundsPadding: 4
      })
    ).toBeNull();
  });
});

it('moves only dirty hit shapes and drops stale point and marquee cells', () => {
  const layers = ['a','b'].map(id => makeDeco({ id, rotation: 30, scaleX: -1 }));
  const index = buildDecorationHitIndex(layers, new Map(layers.map(({id}) =>
    [id, makeRecord(new Rectangle(-5,-5,10,10))])));
  const before = index.entriesById.get('a');
  index.pending = new Map([['a', {x: 100, y: -120}], ['b', {x: 100, y: -120}]]);
  flushTranslations(index);
  expect(index.entriesById.get('a')).toBe(before);
  expect(hitTestDecorationAt(index,0,0)).toBeNull();
  expect(hitTestDecorationAt(index,100,-120)).toBe('a');
  expect(hitTestDecorationsInRect(index,80,-140,120,-100)).toEqual(['a','b']);
  expect(index.rows.has(0)).toBe(false);
});

it('passes clicks through excluded (locked) decorations and skips them in marquee selection', () => {
  const upper = makeDeco({ id: 'upper-locked', x: 0, y: 0 });
  const lower = makeDeco({ id: 'lower-open', x: 0, y: 0 });
  const displays = new Map<string, DecoDisplayRecord>([
    ['upper-locked', makeRecord(new Rectangle(-10, -10, 20, 20))],
    ['lower-open', makeRecord(new Rectangle(-10, -10, 20, 20))]
  ]);
  const index = buildDecorationHitIndex([upper, lower], displays, ['lower-open', 'upper-locked']);
  const locked = new Set(['upper-locked']);

  expect(hitTestDecorationAt(index, 0, 0)).toBe('upper-locked');
  expect(hitTestDecorationAt(index, 0, 0, { excludedIds: locked })).toBe('lower-open');
  expect(
    hitTestDecorationAt(index, 0, 0, {
      selectedIds: ['upper-locked'],
      selectedBoundsPadding: 4,
      excludedIds: locked
    })
  ).toBe('lower-open');
  expect(hitTestDecorationsInRect(index, -15, -15, 15, 15, locked)).toEqual(['lower-open']);
});

it('ignores non-finite pending translations without poisoning hit entries and supports >16 selected ids', () => {
  const layers = Array.from({ length: 20 }, (_, i) => makeDeco({ id: `d-${i}`, x: 0, y: 0 }));
  const displays = new Map<string, DecoDisplayRecord>(
    layers.map(({ id }) => [id, makeRecord(new Rectangle(-10, -10, 20, 20))])
  );
  const index = buildDecorationHitIndex(layers, displays, layers.map((l) => l.id));

  index.pending = new Map([['d-19', { x: Number.NaN, y: 10 }]]);
  flushTranslations(index);
  expect(hitTestDecorationAt(index, 0, 0)).toBe('d-19');

  const hit = hitTestDecorationAt(index, 0, 0, {
    selectedIds: layers.map((l) => l.id),
    selectedBoundsPadding: 4
  });
  expect(hit).toBe('d-19');
});
