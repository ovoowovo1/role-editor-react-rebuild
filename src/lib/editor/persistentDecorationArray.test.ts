import { describe, expect, it } from 'vitest';
import type { DecorationLayer } from '../../types/role';
import {
  PERSISTENT_VECTOR_THRESHOLD,
  samePersistentDecorationArray,
  updateDecorationArray
} from './persistentDecorationArray';

function makeLayer(i: number, x = 0): DecorationLayer {
  return {
    id: `d-${i}`,
    code: String(i),
    assetId: `asset-${i}`,
    name: `Deco ${i}`,
    x,
    y: i,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    visible: true,
    opacity: 1
  };
}

function makeArray(count: number): DecorationLayer[] {
  return Array.from({ length: count }, (_, i) => makeLayer(i));
}

describe('persistentDecorationArray', () => {
  it('preserves immutability and Array semantics at threshold boundaries and deep trees', () => {
    for (const count of [PERSISTENT_VECTOR_THRESHOLD, PERSISTENT_VECTOR_THRESHOLD + 1, 1025, 10_000]) {
      const base = makeArray(count);
      const updated = updateDecorationArray(
        base,
        new Map([
          [0, makeLayer(0, 99)],
          [count - 1, makeLayer(count - 1, -42)]
        ])
      );

      expect(updated).not.toBe(base);
      expect(Array.isArray(updated)).toBe(true);
      expect(updated.length).toBe(count);
      expect(base[0].x).toBe(0);
      expect(base[count - 1].x).toBe(0);
      expect(updated[0].x).toBe(99);
      expect(updated[count - 1].x).toBe(-42);
      expect(updated[Math.floor(count / 2)]).toBe(base[Math.floor(count / 2)]);
    }
  });

  it('supports iteration, map, filter, slice, JSON.stringify, and chained updates', () => {
    const base = makeArray(300);
    const v1 = updateDecorationArray(base, new Map([[5, makeLayer(5, 10)]]));
    const v2 = updateDecorationArray(v1, new Map([[299, makeLayer(299, 20)]]));

    expect(v1[5].x).toBe(10);
    expect(v1[299].x).toBe(0);
    expect(v2[5].x).toBe(10);
    expect(v2[299].x).toBe(20);

    const spread = [...v2];
    expect(spread).toHaveLength(300);
    expect(spread[5].x).toBe(10);
    expect(spread[299].x).toBe(20);

    expect(v2.filter((item) => item.x !== 0).map((item) => item.id)).toEqual(['d-5', 'd-299']);
    expect(v2.slice(4, 6).map((item) => item.x)).toEqual([0, 10]);

    const parsed = JSON.parse(JSON.stringify(v2)) as DecorationLayer[];
    expect(parsed).toHaveLength(300);
    expect(parsed[5].x).toBe(10);
    expect(parsed[299].x).toBe(20);
  });
});

describe('persistent snapshot equality', () => {
  const sameId = (a: DecorationLayer, b: DecorationLayer) => a.id === b.id;
  const sameFields = (a: DecorationLayer, b: DecorationLayer) =>
    sameId(a, b) && a.visible === b.visible && a.assetId === b.assetId && a.x === b.x;

  it.each([129, 1024, 1025, 5000])('compares shared and independent vectors of size %s exactly', (count) => {
    const base = makeArray(count);
    const first = updateDecorationArray(base, new Map([[0, makeLayer(0, 10)]]));
    const second = updateDecorationArray(first, new Map([[count - 1, makeLayer(count - 1, 20)]]));
    const third = updateDecorationArray(second, new Map([[count >> 1, makeLayer(count >> 1, 30)]]));
    let comparisons = 0;
    expect(samePersistentDecorationArray(first, third, (a, b) => { comparisons++; return sameId(a, b); })).toBe(true);
    expect(comparisons).toBe(2);
    expect(samePersistentDecorationArray(third, first, sameFields)).toBe(false);
    const independent = updateDecorationArray([...third], new Map([[0, { ...third[0] }]]));
    expect(samePersistentDecorationArray(independent, third, sameFields)).toBe(true);
    const changed = updateDecorationArray(independent, new Map([[count - 1, { ...third[count - 1], visible: false }]]));
    expect(samePersistentDecorationArray(changed, third, sameFields)).toBe(false);
    expect(samePersistentDecorationArray(changed, third, sameId)).toBe(true);
    expect(samePersistentDecorationArray(base, third, sameFields)).toBeUndefined();
    expect(samePersistentDecorationArray(third, [...third], sameFields)).toBeUndefined();
    const shorter = updateDecorationArray(makeArray(count + 1), new Map([[0, makeLayer(0, 10)]]));
    expect(samePersistentDecorationArray(shorter, third, sameId)).toBe(false);
  });
});
