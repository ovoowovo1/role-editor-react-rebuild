export type UnknownRecord = Record<string, unknown>;

export function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

export function readProperty(value: unknown, key: string): unknown {
  return asRecord(value)?.[key];
}

export function readPath(root: unknown, path: readonly string[]): unknown {
  let current = root;
  for (const key of path) {
    current = readProperty(current, key);
    if (current === undefined) return undefined;
  }
  return current;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** Coerce primitive JSON scalars to string without throwing on objects with null prototypes/toString. */
export function asCoercedString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function asFiniteNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

export function asStrictInteger(value: unknown): number | null {
  const numeric = asFiniteNumberOrNull(value);
  return numeric !== null && Number.isInteger(numeric) ? numeric : null;
}

export function asNumber(value: unknown, fallback = 0): number {
  return asFiniteNumberOrNull(value) ?? fallback;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}
