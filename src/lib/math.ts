export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function clamp01(value: number, nonFiniteFallback = 0): number {
  if (!Number.isFinite(value)) return nonFiniteFallback;
  return clamp(value, 0, 1);
}

/** Clamp (x,y) to a disc of given radius (matches original DecoController.overBorder). */
export function clampToDisc(x: number, y: number, radius: number): { x: number; y: number } {
  const r = Math.max(0.001, radius);
  const len2 = x * x + y * y;
  if (len2 <= r * r) return { x, y };
  const k = r / Math.sqrt(len2);
  return { x: x * k, y: y * k };
}

export function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function normalizeDegrees(value: number): number {
  let out = value % 360;
  if (out > 180) out -= 360;
  if (out < -180) out += 360;
  return round(out, 3);
}

export function normalizeRotationDegrees(radians: number): number {
  const deg = (radians * 180) / Math.PI;
  return round(((deg % 360) + 360) % 360, 3);
}

export function createId(prefix = 'id'): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}_${uuid}`;
  const random = Math.random().toString(36).slice(2, 9);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 500);
}

export function safeNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}
