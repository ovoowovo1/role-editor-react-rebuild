import { describe, expect, it } from 'vitest';
import {
  compareOrderKeys,
  generateKeyBetween,
  generateNKeysBetween,
  UnsplittableFractionalBoundsError
} from './fractionalIndex';

describe('fractional indexing', () => {
  it('generates strictly ascending keys for append, prepend, and repeated midpoint inserts', () => {
    const appended: string[] = [];
    let last: string | null = null;
    for (let i = 0; i < 300; i += 1) {
      const next = generateKeyBetween(last, null);
      if (last !== null) expect(compareOrderKeys(last, next)).toBeLessThan(0);
      appended.push(next);
      last = next;
    }

    const prepended: string[] = [];
    let first: string | null = appended[0];
    for (let i = 0; i < 300; i += 1) {
      const prev = generateKeyBetween(null, first);
      expect(compareOrderKeys(prev, first)).toBeLessThan(0);
      prepended.unshift(prev);
      first = prev;
    }

    // Repeated midpoint insertion between two adjacent keys
    let left = prepended[prepended.length - 1];
    const right = appended[0];
    for (let i = 0; i < 200; i += 1) {
      const mid = generateKeyBetween(left, right);
      expect(compareOrderKeys(left, mid)).toBeLessThan(0);
      expect(compareOrderKeys(mid, right)).toBeLessThan(0);
      left = mid;
    }
  });

  it('generates balanced short keys for bulk N-key insertion', () => {
    const keys = generateNKeysBetween(null, null, 1000);
    expect(keys).toHaveLength(1000);
    for (let i = 1; i < keys.length; i += 1) {
      expect(compareOrderKeys(keys[i - 1], keys[i])).toBeLessThan(0);
    }
    const maxLen = Math.max(...keys.map((k) => k.length));
    expect(maxLen).toBeLessThan(16);

    const largeKeys = generateNKeysBetween(null, null, 5001);
    expect(largeKeys).toHaveLength(5001);
    for (let i = 1; i < largeKeys.length; i += 1) {
      expect(compareOrderKeys(largeKeys[i - 1], largeKeys[i])).toBeLessThan(0);
    }

    const inserted = generateNKeysBetween(keys[10], keys[11], 25);
    expect(inserted).toHaveLength(25);
    expect(compareOrderKeys(keys[10], inserted[0])).toBeLessThan(0);
    expect(compareOrderKeys(inserted[inserted.length - 1], keys[11])).toBeLessThan(0);
    for (let i = 1; i < inserted.length; i += 1) {
      expect(compareOrderKeys(inserted[i - 1], inserted[i])).toBeLessThan(0);
    }
  });

  it('rejects inverted bounds', () => {
    expect(() => generateKeyBetween('b', 'a')).toThrow();
    expect(() => generateKeyBetween('a', 'a')).toThrow();
  });

  it('handles lower-bound zero prefixes and throws explicitly when mathematically unsplittable', () => {
    expect(() => generateKeyBetween(null, '0')).toThrow(UnsplittableFractionalBoundsError);
    expect(() => generateKeyBetween('0', '00')).toThrow(UnsplittableFractionalBoundsError);

    const beforeDoubleZero = generateKeyBetween(null, '00');
    expect(compareOrderKeys(beforeDoubleZero, '00')).toBeLessThan(0);

    const betweenZeroAndTripleZero = generateKeyBetween('0', '000');
    expect(compareOrderKeys('0', betweenZeroAndTripleZero)).toBeLessThan(0);
    expect(compareOrderKeys(betweenZeroAndTripleZero, '000')).toBeLessThan(0);

    const betweenZeroAndZeroOne = generateKeyBetween('0', '01');
    expect(compareOrderKeys('0', betweenZeroAndZeroOne)).toBeLessThan(0);
    expect(compareOrderKeys(betweenZeroAndZeroOne, '01')).toBeLessThan(0);
  });

  it('maintains strict ordering under randomized midpoint/prepend/append stress', () => {
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const keys = generateNKeysBetween(null, null, 10);
    for (let step = 0; step < 300; step += 1) {
      const pos = Math.floor(nextRand() * (keys.length + 1));
      const left = pos > 0 ? keys[pos - 1] : null;
      const right = pos < keys.length ? keys[pos] : null;
      const key = generateKeyBetween(left, right);
      if (left !== null) expect(compareOrderKeys(left, key)).toBeLessThan(0);
      if (right !== null) expect(compareOrderKeys(key, right)).toBeLessThan(0);
      keys.splice(pos, 0, key);
    }
    for (let i = 1; i < keys.length; i += 1) {
      expect(compareOrderKeys(keys[i - 1], keys[i])).toBeLessThan(0);
    }
  });
});
