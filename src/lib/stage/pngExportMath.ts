export type PngExportScale = 1 | 2 | 4;
export type PngExportMode = 'single' | 'showcase';
export type PngExportBackground = 'transparent' | 'dark';

export interface RolePngExportOptions {
  mode: PngExportMode;
  scale: PngExportScale;
  background: PngExportBackground;
  trimTransparent: boolean;
  facingQuarterTurns: number;
  bodyAnimationLabel: string;
}

export const BASE_PNG_SIZE = 256;
export const BASE_TRIM_PADDING = 4;
export const SHOWCASE_DIRECTIONS = [0, 1, 2, 3] as const;

export interface ShowcaseLayout {
  cellSize: number;
  gap: number;
  padX: number;
  padTop: number;
  padBottom: number;
  width: number;
  height: number;
}

export function computePngOutputDimensions(
  mode: PngExportMode,
  scale: PngExportScale,
  background: PngExportBackground
): { width: number; height: number } {
  if (mode === 'single') {
    const size = BASE_PNG_SIZE * scale;
    return { width: size, height: size };
  }
  const layout = computeShowcaseLayout(scale, background);
  return { width: layout.width, height: layout.height };
}

export function computeShowcaseLayout(
  scale: PngExportScale,
  background: PngExportBackground
): ShowcaseLayout {
  const cellSize = BASE_PNG_SIZE * scale;
  const gap = background === 'dark' ? 16 * scale : 0;
  const padX = background === 'dark' ? 24 * scale : 0;
  const padTop = background === 'dark' ? 24 * scale : 0;
  const padBottom = background === 'dark' ? 56 * scale : 0;
  const count = SHOWCASE_DIRECTIONS.length;
  return {
    cellSize,
    gap,
    padX,
    padTop,
    padBottom,
    width: padX * 2 + cellSize * count + gap * (count - 1),
    height: padTop + cellSize + padBottom
  };
}

export function computeTrimmedBounds(
  bounds: { minX: number; minY: number; maxX: number; maxY: number } | null,
  canvasWidth: number,
  canvasHeight: number,
  padding: number
): { x: number; y: number; width: number; height: number } {
  if (!bounds) {
    return { x: 0, y: 0, width: canvasWidth, height: canvasHeight };
  }
  const x = Math.max(0, bounds.minX - padding);
  const y = Math.max(0, bounds.minY - padding);
  const maxX = Math.min(canvasWidth - 1, bounds.maxX + padding);
  const maxY = Math.min(canvasHeight - 1, bounds.maxY + padding);
  return {
    x,
    y,
    width: Math.max(1, maxX - x + 1),
    height: Math.max(1, maxY - y + 1)
  };
}

export function buildPngExportFilename(mode: PngExportMode, scale: PngExportScale): string {
  return mode === 'showcase' ? `role-showcase-${scale}x.png` : `role-${scale}x.png`;
}
