/**
 * Zero-dependency Base-62 lexicographic fractional indexing.
 * All comparisons use strict ASCII code point order (never localeCompare) so
 * every browser and Cloudflare Worker converges to identical layer order.
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = DIGITS.length;
const FIRST_CHAR = DIGITS[0];
const MID_CHAR = DIGITS[Math.floor(BASE / 2)];

export class UnsplittableFractionalBoundsError extends Error {
  constructor(a: string | null, b: string | null) {
    super(`Cannot generate fractional index between "${a}" and "${b}"`);
    this.name = 'UnsplittableFractionalBoundsError';
  }
}

export function compareOrderKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isValidBetween(a: string | null, candidate: string, b: string | null): boolean {
  if (candidate.length === 0) return false;
  if (a !== null && compareOrderKeys(a, candidate) >= 0) return false;
  if (b !== null && compareOrderKeys(candidate, b) >= 0) return false;
  return true;
}

function digitAt(key: string | null, index: number, fallback: number): number {
  if (!key || index >= key.length) return fallback;
  const idx = DIGITS.indexOf(key[index]);
  return idx >= 0 ? idx : fallback;
}

/**
 * Generates a fractional key strictly between `a` and `b` in ASCII order:
 * - `a === null && b === null` -> midpoint key
 * - `a === null` -> key strictly less than `b`
 * - `b === null` -> key strictly greater than `a`
 * - both non-null -> key with `a < key < b`
 */
export function generateKeyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && compareOrderKeys(a, b) >= 0) {
    throw new Error(`Invalid fractional index bounds: "${a}" >= "${b}"`);
  }

  if (a === null && b === null) {
    return MID_CHAR;
  }

  let prefix = '';
  const maxLen = Math.max(a?.length ?? 0, b?.length ?? 0) + 2;

  for (let index = 0; index < maxLen; index += 1) {
    const low = a === null ? 0 : digitAt(a, index, 0);
    const high = b === null ? BASE : digitAt(b, index, BASE);

    if (low === high) {
      prefix += DIGITS[low];
      const canTerminateWithZero = b !== null && /^0+$/.test(b.slice(prefix.length));
      if (isValidBetween(a, prefix, b) && (!prefix.endsWith(FIRST_CHAR) || canTerminateWithZero)) {
        return prefix;
      }
      continue;
    }

    if (high - low > 1) {
      const mid = low + Math.floor((high - low) / 2);
      const candidate = prefix + DIGITS[mid];
      if (isValidBetween(a, candidate, b)) {
        return candidate;
      }
    }

    // Adjacent digits (high === low + 1): extend under `low` and pick midpoint above `a`'s suffix.
    prefix += DIGITS[low];
    if (a === null) {
      // b starts with prefix + DIGITS[high]...; any non-empty suffix under `low` is < b,
      // and picking MID_CHAR leaves ample room before and after.
      const candidate = prefix + MID_CHAR;
      if (isValidBetween(a, candidate, b)) {
        return candidate;
      }
    } else if (index + 1 >= a.length) {
      const candidate = prefix + MID_CHAR;
      if (isValidBetween(a, candidate, b)) {
        return candidate;
      }
    } else {
      // Keep descending while tracking only `a` (since prefix < b already holds!).
      for (let sub = index + 1; sub < a.length + 2; sub += 1) {
        const aDigit = digitAt(a, sub, 0);
        if (aDigit < BASE - 1) {
          const mid = aDigit + Math.ceil((BASE - aDigit) / 2);
          const candidate = prefix + DIGITS[Math.min(BASE - 1, mid)];
          if (isValidBetween(a, candidate, b)) {
            return candidate;
          }
        }
        prefix += DIGITS[aDigit];
      }
      const tailCandidate = prefix + MID_CHAR;
      if (isValidBetween(a, tailCandidate, b)) {
        return tailCandidate;
      }
    }
  }

  const fallback = `${prefix}${FIRST_CHAR}${MID_CHAR}`;
  if (isValidBetween(a, fallback, b)) {
    return fallback;
  }
  throw new UnsplittableFractionalBoundsError(a, b);
}

/** A dense successor for a single unbounded tail insertion. Interleaved
 * insertions still use the ordinary fractional index and ASCII ordering. */
export function generateAppendKey(last: string, reserve: 2 | 3 = 3): string {
  if (!/^[0-9A-Za-z]+$/.test(last)) return generateKeyBetween(last, null);
  for (let i = last.length - 1; i >= 0; i -= 1) {
    const digit = DIGITS.indexOf(last[i]);
    if (digit === BASE - 1) continue;
    const prefix = last.slice(0, i) + DIGITS[digit + 1];
    const remaining = last.length - i - 1;
    // Avoid trailing zero, which can make a later midpoint unsplittable.
    return remaining ? prefix + FIRST_CHAR.repeat(remaining - 1) + '1' : prefix;
  }
  // Reserve digits at overflow so monotonically growing tails do not
  // immediately extend again. Ordinary single insertions reserve three.
  return last + FIRST_CHAR.repeat(reserve - 1) + '1';
}

/** A dense predecessor for a single unbounded prefix insertion. Leave a
 * nonzero final digit so ordinary inserts can still split its adjacent gaps. */
export function generatePrependKey(first: string, reserve: 2 | 3 = 3): string {
  if (!/^[0-9A-Za-z]*[1-9A-Za-z]$/.test(first)) return generateKeyBetween(null, first);
  // A previous edit may have left a long key even with a large open gap
  // in front of it. Use the ordinary midpoint if it can shed that prefix.
  if (first.length > 8) {
    const midpoint = generateKeyBetween(null, first);
    if (midpoint.length + 2 < first.length) return midpoint;
  }
  const lastDigit = DIGITS[BASE - 1];
  for (let i = first.length - 1; i >= 0; i -= 1) {
    const digit = DIGITS.indexOf(first[i]);
    const remaining = first.length - i - 1;
    if (digit === 0 || (digit === 1 && remaining === 0)) continue;
    return first.slice(0, i) + DIGITS[digit - 1] + lastDigit.repeat(remaining);
  }
  return first.slice(0, -1) + FIRST_CHAR + lastDigit.repeat(reserve);
}

const TIGHT_UPPER_PAD = 'zzzzzz';

function squeezedLane(left: string, right: string) {
  if (right.startsWith(left)) {
    const suffix = right.slice(left.length);
    if (/^0{4,}[1-9A-Za-z][0-9A-Za-z]*$/.test(suffix) && !suffix.endsWith(FIRST_CHAR)) {
      return { prefix: left, suffix, step: generatePrependKey };
    }
  } else if (left.includes(TIGHT_UPPER_PAD)) {
    let shared = 0;
    while (left[shared] === right[shared]) shared += 1;
    const prefix = left.slice(0, shared + 1);
    const suffix = left.slice(shared + 1);
    if (suffix.startsWith(TIGHT_UPPER_PAD) && /^[0-9A-Za-z]*[1-9A-Za-z]$/.test(suffix)) {
      return { prefix, suffix, step: generateAppendKey };
    }
  }
}

/** Prefer a dense key when the ordinary gap is already squeezed. */
export function generateLayerInsertKey(left: string | null, right: string | null): string {
  if (right === null && left !== null) return generateAppendKey(left);
  if (left === null && right !== null) return generatePrependKey(right);
  const midpoint = generateKeyBetween(left, right);
  if (left === null || right === null) return midpoint;
  const lane = squeezedLane(left, right);
  if (!lane) return midpoint;
  const dense = lane.prefix + lane.step(lane.suffix);
  return dense.length <= midpoint.length && isValidBetween(left, dense, right) ? dense : midpoint;
}

/**
 * Generates `count` strictly ascending keys between `a` and `b` using balanced
 * recursive bisection so bulk insertions keep key lengths logarithmic.
 */
export function generateNKeysBetween(a: string | null, b: string | null, count: number): string[] {
  if (count <= 0) return [];
  if (count === 1) return [generateKeyBetween(a, b)];

  const midIndex = Math.floor(count / 2);
  const midKey = generateKeyBetween(a, b);
  const left = generateNKeysBetween(a, midKey, midIndex);
  const right = generateNKeysBetween(midKey, b, count - midIndex - 1);
  return [...left, midKey, ...right];
}

export const MAX_DENSE_MEMBER_BATCH = 32;

/** Reserve room after repeated edge additions, with a bounded key-size cost. */
export function tryDenseLayerEdgeBatch(left: string | null, right: string | null, count: number, ordinaryKeys?: readonly string[]): string[] | undefined {
  if (count < 2 || count > MAX_DENSE_MEMBER_BATCH) return;
  const deepTail = right === null && left !== null && left.length >= 9 && /^[0-9A-Za-z]+$/.test(left);
  const deepFront = left === null && right !== null && right.length >= 9 && /^0{7,}[0-9A-Za-z]*[1-9A-Za-z]$/.test(right);
  if (!deepTail && !deepFront) return;
  const ordinary = ordinaryKeys ?? generateNKeysBetween(left, right, count);
  const dense = new Array<string>(count);
  const nextEdge = deepTail ? generateAppendKey : generatePrependKey;
  let edge = deepTail ? (left ?? '') : (right ?? '');
  if (!edge) return;
  let extra = 0;
  for (let i = 0; i < count; i++) {
    edge = nextEdge(edge);
    const position = deepTail ? i : count - i - 1;
    dense[position] = edge;
    extra += edge.length - ordinary[position].length;
  }
  if (extra <= 2 * count) return dense;
}

export function tryDenseLayerBoundedBatch(left: string, right: string, count: number): string[] | undefined {
  if (count < 2 || count > MAX_DENSE_MEMBER_BATCH || left >= right) return;
  const lane = squeezedLane(left, right);
  // Wait for a genuinely deep run. Mildly squeezed imported keys can
  // occur in dispersed workloads that never need the extra reservation.
  if (!lane || lane.suffix.length < 14) return;
  const keys = new Array<string>(count);
  let suffix = lane.suffix;
  for (let i = 0; i < count; i++) {
    suffix = lane.step(suffix, 2);
    const candidate = lane.prefix + suffix;
    if (!isValidBetween(left, candidate, right)) return;
    keys[lane.step === generateAppendKey ? i : count - i - 1] = candidate;
  }
  const ordinary = generateNKeysBetween(left, right, count);
  let extra = 0;
  for (let i = 0; i < count; i++) extra += keys[i].length - ordinary[i].length;
  if (extra <= count) return keys;
}
