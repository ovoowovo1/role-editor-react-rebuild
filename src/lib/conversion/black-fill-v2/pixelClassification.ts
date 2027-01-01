export const BLACK_CHROMA_LIMIT = 8;
export const LEAK_CHROMA_LIMIT = 12;
export const LEAK_BRIGHTNESS_PAD = 8;
export const LEAK_MIN_ALPHA = 24;

export function isSolidBlack(r: number, g: number, b: number, a: number, threshold: number): boolean {
  const hi = Math.max(r, g, b);
  return a >= 245 && hi <= threshold && hi - Math.min(r, g, b) <= BLACK_CHROMA_LIMIT;
}

export function isColorLeak(r: number, g: number, b: number, a: number, threshold: number): boolean {
  if (a < LEAK_MIN_ALPHA) return false;
  const hi = Math.max(r, g, b);
  return hi > threshold + LEAK_BRIGHTNESS_PAD || hi - Math.min(r, g, b) > LEAK_CHROMA_LIMIT;
}

export function isWhiteSolidPixel(r: number, g: number, b: number, a: number, threshold: number): boolean {
  if (a < 245) return false;
  const lo = Math.min(r, g, b);
  const chroma = Math.max(r, g, b) - lo;
  return 255 - lo <= threshold && chroma <= Math.max(8, threshold);
}

export function isWhiteLeakPixel(r: number, g: number, b: number, a: number, threshold: number): boolean {
  if (a < LEAK_MIN_ALPHA) return false;
  const lo = Math.min(r, g, b);
  const chroma = Math.max(r, g, b) - lo;
  return 255 - lo > threshold + LEAK_BRIGHTNESS_PAD || chroma > Math.max(8, threshold) + 4;
}
