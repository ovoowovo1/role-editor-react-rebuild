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
