import { camps } from '../../mock/options';
import { t } from '../../i18n';
import type { RoleDocument } from '../../types/role';
import { renderRoleDirectionsWithSingleApp } from './fullRoleRenderer';
import {
  BASE_PNG_SIZE,
  BASE_TRIM_PADDING,
  SHOWCASE_DIRECTIONS,
  buildPngExportFilename,
  computePngOutputDimensions,
  computeShowcaseLayout,
  computeTrimmedBounds,
  type PngExportBackground,
  type PngExportMode,
  type PngExportScale,
  type RolePngExportOptions,
  type ShowcaseLayout
} from './pngExportMath';

export {
  BASE_PNG_SIZE,
  BASE_TRIM_PADDING,
  SHOWCASE_DIRECTIONS,
  buildPngExportFilename,
  computePngOutputDimensions,
  computeShowcaseLayout,
  computeTrimmedBounds,
  type PngExportBackground,
  type PngExportMode,
  type PngExportScale,
  type RolePngExportOptions,
  type ShowcaseLayout
};

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode PNG blob.'));
    }, 'image/png');
  });
}

export async function renderRolePngBlob(
  role: RoleDocument,
  options: RolePngExportOptions
): Promise<Blob> {
  const { mode, scale, background, trimTransparent, facingQuarterTurns, bodyAnimationLabel } = options;
  const cellSize = BASE_PNG_SIZE * scale;

  if (mode === 'single') {
    const shouldTrim = trimTransparent && background === 'transparent';
    let resultBlob: Blob | null = null;
    await renderRoleDirectionsWithSingleApp(
      role,
      {
        width: cellSize,
        height: cellSize,
        background: background === 'dark' ? '#082330' : 'transparent',
        stageScale: scale,
        directions: [facingQuarterTurns],
        bodyAnimationLabel,
        computeAlphaBounds: shouldTrim
      },
      async (frame) => {
        if (!shouldTrim) {
          resultBlob = await canvasToPngBlob(frame.canvas);
          return;
        }
        const crop = computeTrimmedBounds(
          frame.nonTransparentBounds,
          frame.width,
          frame.height,
          BASE_TRIM_PADDING * scale
        );
        if (crop.x === 0 && crop.y === 0 && crop.width === frame.width && crop.height === frame.height) {
          resultBlob = await canvasToPngBlob(frame.canvas);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = crop.width;
        canvas.height = crop.height;
        try {
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Canvas 2D context is unavailable.');
          if (frame.imageData) {
            ctx.putImageData(frame.imageData, -crop.x, -crop.y, crop.x, crop.y, crop.width, crop.height);
          } else {
            ctx.drawImage(frame.canvas, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
          }
          resultBlob = await canvasToPngBlob(canvas);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    );
    if (!resultBlob) throw new Error('Failed to render PNG frame.');
    return resultBlob;
  }

  // 4-direction showcase sheet (single Pixi WebGL context rotated across all 4 angles)
  const layout = computeShowcaseLayout(scale, background);
  const canvas = document.createElement('canvas');
  canvas.width = layout.width;
  canvas.height = layout.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context is unavailable.');

    if (background === 'dark') {
      const grad = ctx.createLinearGradient(0, 0, 0, layout.height);
      grad.addColorStop(0, '#093444');
      grad.addColorStop(1, '#04121b');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, layout.width, layout.height);
    }

    let frameIndex = 0;
    await renderRoleDirectionsWithSingleApp(
      role,
      {
        width: cellSize,
        height: cellSize,
        background: 'transparent',
        stageScale: scale,
        directions: SHOWCASE_DIRECTIONS,
        bodyAnimationLabel,
        computeAlphaBounds: false
      },
      (frame) => {
        const i = frameIndex++;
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

        ctx.drawImage(frame.canvas, x, y, layout.cellSize, layout.cellSize);

        if (background === 'dark') {
          ctx.fillStyle = 'rgba(188, 239, 255, 0.85)';
          ctx.font = `600 ${13 * scale}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText(`${i * 90}°`, x + layout.cellSize / 2, y + layout.cellSize + 22 * scale);
        }
      }
    );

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

    return await canvasToPngBlob(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
