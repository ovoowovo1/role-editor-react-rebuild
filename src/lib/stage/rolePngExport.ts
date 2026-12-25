import { camps } from '../../mock/options';
import { t } from '../../i18n';
import type { RoleDocument } from '../../types/role';
import { renderFullRoleToDataUrl } from './fullRoleRenderer';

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

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode PNG blob.'));
    }, 'image/png');
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode rendered frame image.'));
    img.src = src;
  });
}

export function buildPngExportFilename(mode: PngExportMode, scale: PngExportScale): string {
  return mode === 'showcase' ? `role-showcase-${scale}x.png` : `role-${scale}x.png`;
}

export async function renderRolePngBlob(
  role: RoleDocument,
  options: RolePngExportOptions
): Promise<Blob> {
  const { mode, scale, background, trimTransparent, facingQuarterTurns, bodyAnimationLabel } = options;
  const cellSize = BASE_PNG_SIZE * scale;

  if (mode === 'single') {
    const rendered = await renderFullRoleToDataUrl(role, {
      width: cellSize,
      height: cellSize,
      background: background === 'dark' ? '#082330' : 'transparent',
      stageScale: scale,
      facingQuarterTurns,
      bodyAnimationLabel,
      includeImageData: trimTransparent && background === 'transparent'
    });

    const crop = trimTransparent && background === 'transparent'
      ? computeTrimmedBounds(rendered.nonTransparentBounds, rendered.width, rendered.height, BASE_TRIM_PADDING * scale)
      : { x: 0, y: 0, width: rendered.width, height: rendered.height };

    const canvas = document.createElement('canvas');
    canvas.width = crop.width;
    canvas.height = crop.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context is unavailable.');

    const img = await loadImage(rendered.dataUrl);
    ctx.drawImage(img, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    return canvasToPngBlob(canvas);
  }

  // 4-direction showcase sheet
  const layout = computeShowcaseLayout(scale, background);
  const canvas = document.createElement('canvas');
  canvas.width = layout.width;
  canvas.height = layout.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable.');

  if (background === 'dark') {
    const grad = ctx.createLinearGradient(0, 0, 0, layout.height);
    grad.addColorStop(0, '#093444');
    grad.addColorStop(1, '#04121b');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, layout.width, layout.height);
  }

  const frames = await Promise.all(
    SHOWCASE_DIRECTIONS.map((dir) =>
      renderFullRoleToDataUrl(role, {
        width: cellSize,
        height: cellSize,
        background: 'transparent',
        stageScale: scale,
        facingQuarterTurns: dir,
        bodyAnimationLabel
      })
    )
  );

  const images = await Promise.all(frames.map((frame) => loadImage(frame.dataUrl)));

  for (let i = 0; i < images.length; i += 1) {
    const x = layout.padX + i * (layout.cellSize + layout.gap);
    const y = layout.padTop;

    if (background === 'dark') {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      ctx.strokeStyle = 'rgba(142, 232, 255, 0.25)';
      ctx.lineWidth = Math.max(1, scale);
      ctx.beginPath();
      ctx.roundRect(x, y, layout.cellSize, layout.cellSize, 12 * scale);
      ctx.fill();
      ctx.stroke();
    }

    ctx.drawImage(images[i], x, y, layout.cellSize, layout.cellSize);

    if (background === 'dark') {
      ctx.fillStyle = 'rgba(188, 239, 255, 0.85)';
      ctx.font = `600 ${13 * scale}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(`${i * 90}°`, x + layout.cellSize / 2, y + layout.cellSize + 22 * scale);
    }
  }

  if (background === 'dark') {
    const campEntry = camps.find((c) => c.code === role.camp);
    const campName = campEntry ? t(`camp.${campEntry.code}`) : role.camp;
    const genderLabel = t(role.gender === 'female' ? 'gender.female' : 'gender.male');
    const layersLabel = t('exportPng.layersCount', { count: role.decorations.length + 1 });
    ctx.fillStyle = 'rgba(230, 247, 255, 0.9)';
    ctx.font = `600 ${12 * scale}px system-ui, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText(`${campName} · ${genderLabel} · ${layersLabel}`, layout.padX, layout.height - 14 * scale);
  }

  return canvasToPngBlob(canvas);
}
