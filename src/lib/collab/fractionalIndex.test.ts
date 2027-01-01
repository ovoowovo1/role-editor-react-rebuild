import { describe, expect, it } from 'vitest';
import { localOrderUpdates } from './role-yjs/orderKeys';
import {
  compareOrderKeys,
  generateAppendKey,
  generateKeyBetween,
  generateLayerInsertKey,
  generateNKeysBetween,
  generatePrependKey,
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

  it('allocates short tail keys while allowing legacy middle and tail writes', () => {
    let last = 'z';
    for (let i = 0; i < 5_000; i += 1) {
      const next = generateAppendKey(last);
      expect(compareOrderKeys(last, next)).toBeLessThan(0);
      expect(next).toMatch(/^[0-9A-Za-z]+$/);
      expect(next.endsWith('0')).toBe(false);
      expect(compareOrderKeys(generateKeyBetween(last, next), next)).toBeLessThan(0);
      last = next;
    }
    expect(last).toHaveLength(4);
    const legacy = generateKeyBetween(last, null);
    expect(compareOrderKeys(legacy, generateAppendKey(legacy))).toBeLessThan(0);
    expect(generateAppendKey('0zz')).toBe('101');
  });

  it('allocates short prefix keys while leaving space for mixed old and new writers', () => {
    let first = 'V';
    for (let i = 0; i < 3_000; i += 1) {
      const next = generatePrependKey(first);
      expect(next).toMatch(/^[0-9A-Za-z]*[1-9A-Za-z]$/);
      expect(compareOrderKeys(next, first)).toBeLessThan(0);
      expect(next.length).toBeLessThanOrEqual(4);
      const legacyMiddle = generateKeyBetween(next, first);
      expect(compareOrderKeys(next, legacyMiddle)).toBeLessThan(0);
      expect(compareOrderKeys(legacyMiddle, first)).toBeLessThan(0);
      first = next;
    }
    const distantLegacy = 'z'.repeat(500);
    expect(generatePrependKey(distantLegacy)).toBe(generateKeyBetween(null, distantLegacy));
    expect(generatePrependKey('00')).toBe('0');
    expect(() => generatePrependKey('0')).toThrow(UnsplittableFractionalBoundsError);
  });

  it('keeps common single-insert gaps identical while bounding a long prefix run', () => {
    for (const [left, right] of [
      ['G', 'V'],
      ['V', 'V0001'],
      ['V', 'V0000V0']
    ]) {
      expect(generateLayerInsertKey(left, right)).toBe(generateKeyBetween(left, right));
    }
    const left = 'V';
    let right = 'VV';
    let plainRight = right;
    let denseBytes = 0;
    let oldBytes = 0;
    for (let i = 0; i < 600; i += 1) {
      const next = generateLayerInsertKey(left, right);
      expect(left < next && next < right).toBe(true);
      expect(next.endsWith('0')).toBe(false);
      expect(compareOrderKeys(generateKeyBetween(next, right), right)).toBeLessThan(0);
      denseBytes += next.length;
      right = next;
      plainRight = generateKeyBetween(left, plainRight);
      oldBytes += plainRight.length;
    }
    expect(denseBytes).toBeLessThan(oldBytes / 2);
  });

  it('uses denser successors before a fixed anchor only after a long high-digit run', () => {
    for (const [left, right] of [
      ['UzV', 'V'],
      ['UzzzzzV', 'V'],
      ['Uzzzzzz0', 'V'],
      ['AzzzzzzV', 'AzzzzzzW']
    ]) {
      expect(generateLayerInsertKey(left, right)).toBe(generateKeyBetween(left, right));
    }
    const right = 'V';
    let left = 'U';
    let plainLeft = left;
    let denseBytes = 0;
    let oldBytes = 0;
    for (let i = 0; i < 600; i += 1) {
      const ordinary = generateKeyBetween(left, right);
      const next = generateLayerInsertKey(left, right);
      expect(left < next && next < right).toBe(true);
      expect(next.length).toBeLessThanOrEqual(ordinary.length);
      expect(next.endsWith('0')).toBe(false);
      expect(compareOrderKeys(generateKeyBetween(left, next), next)).toBeLessThan(0);
      denseBytes += next.length;
      left = next;
      plainLeft = generateKeyBetween(plainLeft, right);
      oldBytes += plainLeft.length;
    }
    expect(denseBytes).toBeLessThan(oldBytes / 2);
  });

  it('generates balanced short keys for bulk N-key insertion', () => {
    const keys = generateNKeysBetween(null, null, 1000);
    expect(keys).toHaveLength(1000);
    for (let i = 1; i < keys.length; i += 1) {
      expect(compareOrderKeys(keys[i - 1], keys[i])).toBeLessThan(0);
    }
    const maxLen = Math.max(...keys.map(k => k.length));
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

describe('compact global layer order edges', () => {
  it('leaves remote additions and their order keys intact', () => {
    const current = new Map([
      ['old', 'u'],
      ['remote', 'x']
    ]);
    const existing = ['old'];
    const local = ['old', 'new'];
    // The remote layer still follows the just-added layer, so this is
    // bounded even though the local snapshot called it the tail.
    expect(localOrderUpdates(existing, local, current, 'all')).toEqual(localOrderUpdates(existing, local, current));
    expect([...localOrderUpdates(existing, local, current, 'all').keys()]).toEqual(['new']);
    expect(localOrderUpdates(existing, local, new Map([['old', 'u']]), 'all')).toEqual(new Map([['new', 'v']]));
  });

  it('compacts only a truly first insertion without moving existing keys', () => {
    const before = ['old'];
    const after = ['new', 'old'];
    expect(localOrderUpdates(before, after, new Map([['old', 'u']]), 'all')).toEqual(new Map([['new', 't']]));
    for (const current of [
      new Map([
        ['old', 'u'],
        ['remote', 'A']
      ]),
      new Map([['old', '0']])
    ]) {
      expect(localOrderUpdates(before, after, current, 'all')).toEqual(localOrderUpdates(before, after, current));
    }
  });

  it('can restrict a single insertion to bounded member gaps without changing edge keys', () => {
    const before = ['lower', 'upper'];
    const between = ['lower', 'new', 'upper'];
    const keys = new Map([
      ['lower', 'UzzzzzzV'],
      ['upper', 'V']
    ]);
    expect(localOrderUpdates(before, between, keys, 'bounded')).toEqual(new Map([['new', 'UzzzzzzW']]));
    const atEdge = ['lower', 'upper', 'new'];
    expect(localOrderUpdates(before, atEdge, keys, 'bounded')).toEqual(localOrderUpdates(before, atEdge, keys));
    expect(localOrderUpdates(before, ['upper', 'lower'], keys, 'bounded')).toEqual(localOrderUpdates(before, ['upper', 'lower'], keys));
  });

  it('compacts a single existing move between anchors, not bulk movement or an edge', () => {
    const before = ['moved', 'front', 'lo', 'hi', 'end'];
    const current = new Map([
      ['moved', 'A'],
      ['front', 'G'],
      ['lo', 'UzzzzzzV'],
      ['hi', 'V'],
      ['end', 'y']
    ]);
    const bounded = ['front', 'lo', 'moved', 'hi', 'end'];
    expect(localOrderUpdates(before, bounded, current, 'move')).toEqual(new Map([['moved', 'UzzzzzzW']]));
    for (const after of [
      ['front', 'lo', 'hi', 'end', 'moved'],
      ['end', 'hi', 'lo', 'front', 'moved']
    ]) {
      expect(localOrderUpdates(before, after, current, 'move')).toEqual(localOrderUpdates(before, after, current));
    }
  });

  it('keeps the LIS tie-break for an adjacent swap', () => {
    const original = ['front', 'left', 'right', 'end'];
    const target = ['front', 'right', 'left', 'end'];
    const current = new Map([
      ['front', 'G'],
      ['left', 'U'],
      ['right', 'V'],
      ['end', 'y']
    ]);
    // The ordinary LIS keeps the lower original rank (left).
    const updates = localOrderUpdates(original, target, current, 'move');
    expect([...updates.keys()]).toEqual(['right']);
    expect(updates).toEqual(localOrderUpdates(original, target, current));
  });

  it('uses the ordinary planner if a remote key changes the anchor order', () => {
    const original = ['front', 'moving', 'mid', 'anchor', 'end'];
    const target = ['front', 'mid', 'anchor', 'moving', 'end'];
    const current = new Map([
      ['front', 'G'],
      ['moving', 'U'],
      ['mid', 'W'],
      ['anchor', 'V'],
      ['end', 'y']
    ]);
    expect(localOrderUpdates(original, target, current, 'move')).toEqual(localOrderUpdates(original, target, current));
    current.set('remote', 'X');
    expect(localOrderUpdates(original, target, current, 'move')).toEqual(localOrderUpdates(original, target, current));
  });
});
