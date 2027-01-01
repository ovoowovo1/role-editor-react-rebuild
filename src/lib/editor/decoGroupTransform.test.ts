import { describe, expect, it } from 'vitest';
import { makeRoleDocument } from '../../test/roleFixtures';
import type { DecorationLayer } from '../../types/role';
import { applyGroupParentToItem, deriveFirstItemPosition, snapshotGroupSelection, snapshotKeyFromIds } from './decoGroupTransform';
import { applySingleTransformPatchToSelectedRole, nextGroupTransformForPatch, selectionRatioBounds } from './editorGroupTransformCommands';

function layer(id: string, patch: Partial<DecorationLayer> = {}): DecorationLayer {
  return {
    id,
    code: id,
    assetId: id,
    name: id,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    visible: true,
    opacity: 1,
    ...patch
  };
}

describe('deco group transform', () => {
  it('captures centroid and stable key for multi-selection snapshots', () => {
    const snapshot = snapshotGroupSelection([layer('a', { x: 0 }), layer('b', { x: 10 })]);

    expect(snapshotKeyFromIds(['a', 'b'])).toBe('a|b');
    expect(snapshot).toMatchObject({
      key: 'a|b',
      centroidX: 5,
      centroidY: 0,
      firstId: 'a'
    });
    expect(snapshotGroupSelection([layer('a')])).toBeNull();
  });

  it('applies parent translation and rotation to child transforms', () => {
    const snapshot = snapshotGroupSelection([layer('a', { x: 0 }), layer('b', { x: 10 })]);
    expect(snapshot).not.toBeNull();

    const translated = applyGroupParentToItem({ scaleX: 1, scaleY: 1, rotationDeg: 0, dx: 5, dy: 0 }, snapshot!, 'a');
    const rotated = applyGroupParentToItem({ scaleX: 1, scaleY: 1, rotationDeg: 90, dx: 0, dy: 0 }, snapshot!, 'b');

    expect(translated).toMatchObject({ x: 5, y: 0, scaleX: 1, scaleY: 1, rotation: 0 });
    expect(rotated?.x).toBeCloseTo(5);
    expect(rotated?.y).toBeCloseTo(5);
    expect(rotated?.rotation).toBeCloseTo(90);
    expect(deriveFirstItemPosition({ scaleX: 1, scaleY: 1, rotationDeg: 0, dx: 5, dy: 0 }, snapshot!)).toEqual({
      x: 5,
      y: 0
    });
  });

  it('preserves signed flip information through matrix decomposition', () => {
    const snapshot = snapshotGroupSelection([layer('a', { x: 0 }), layer('b', { x: 10 })]);
    const flipped = applyGroupParentToItem({ scaleX: -1, scaleY: 1, rotationDeg: 0, dx: 0, dy: 0 }, snapshot!, 'b');

    expect(flipped?.x).toBeCloseTo(0);
    expect(flipped?.scaleX).toBeCloseTo(1);
    expect(flipped?.scaleY).toBeCloseTo(-1);
  });

  it('preserves negative scaleY sign on scale/ratio edits and returns ratio bounds for single head deco', () => {
    const verticallyFlipped = layer('a', { scaleX: 1, scaleY: -1.5 });
    const role = makeRoleDocument({ decorations: [verticallyFlipped] });

    const scaled = applySingleTransformPatchToSelectedRole(role, ['a'], { scale: 2 });
    expect(scaled.decorations[0].scaleX).toBeCloseTo(2);
    expect(scaled.decorations[0].scaleY).toBeCloseTo(-3);

    const ratioed = applySingleTransformPatchToSelectedRole(role, ['a'], { ratio: 0.5 });
    expect(ratioed.decorations[0].scaleY).toBeCloseTo(-0.5);

    const snapshot = snapshotGroupSelection([layer('a', { x: 0 }), layer('b', { x: 10 })])!;
    const groupPatched = nextGroupTransformForPatch({
      currentTransform: { scaleX: 1, scaleY: -1, rotationDeg: 0, dx: 0, dy: 0 },
      snapshot,
      first: layer('a', { x: 0 }),
      patch: { scale: 2 },
      scaleBounds: { min: 0.001, max: 5 },
      positionRange: 100
    });
    expect(groupPatched.scaleY).toBeCloseTo(-2);

    const headDeco = layer('h', { code: 'head' });
    expect(selectionRatioBounds([headDeco], null)).toEqual({ min: 0.001, max: 5 });
  });
});
