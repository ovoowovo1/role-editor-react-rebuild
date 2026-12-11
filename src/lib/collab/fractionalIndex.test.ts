import { describe, expect, it } from 'vitest';
import { compareOrderKeys, generateKeyBetween, generateNKeysBetween } from './fractionalIndex';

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
});
