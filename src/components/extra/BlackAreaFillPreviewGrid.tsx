import { useEffect, useRef, useState } from 'react';
import { t } from '../../i18n';
import {
  BLACK_AREA_FILL_STRATEGIES,
  type BlackAreaFillPreviewFrame,
  type BlackAreaFillStrategyId,
  type BlackAreaFillStrategySnapshot
} from '../../types/blackAreaFill';
import { formatNumber } from './extraPanelModels';

export interface BlackAreaFillPreviewGridProps {
  snapshots: Record<BlackAreaFillStrategyId, BlackAreaFillStrategySnapshot>;
  championId: BlackAreaFillStrategyId | null;
  activeStrategyId: BlackAreaFillStrategyId;
  autoFollowChampion: boolean;
  running: boolean;
  onSelectStrategy(strategy: BlackAreaFillStrategyId): void;
  onToggleAutoChampion(): void;
}

function drawPreviewFrame(
  canvas: HTMLCanvasElement,
  frame: BlackAreaFillPreviewFrame,
  highlightGaps: boolean
): void {
  if (frame.width <= 0 || frame.height <= 0) return;
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const img = ctx.createImageData(frame.width, frame.height);
  const out = img.data;
  const cells = frame.cells;
  const len = Math.min(cells.length, frame.width * frame.height);

  for (let i = 0; i < len; i += 1) {
    const o = i * 4;
    const code = cells[i];
    if (code === 0) {
      out[o] = 11;
      out[o + 1] = 24;
      out[o + 2] = 34;
      out[o + 3] = 255;
    } else if (code === 1) {
      if (highlightGaps) {
        out[o] = 239;
        out[o + 1] = 68;
        out[o + 2] = 68;
        out[o + 3] = 255;
      } else {
        out[o] = 30;
        out[o + 1] = 51;
        out[o + 2] = 69;
        out[o + 3] = 255;
      }
    } else if (code === 2) {
      out[o] = 5;
      out[o + 1] = 7;
      out[o + 2] = 10;
      out[o + 3] = 255;
    } else if (code === 3) {
      out[o] = 124;
      out[o + 1] = 58;
      out[o + 2] = 20;
      out[o + 3] = 255;
    } else if (code === 4) {
      out[o] = 56;
      out[o + 1] = 189;
      out[o + 2] = 248;
      out[o + 3] = 255;
    } else {
      out[o] = 249;
      out[o + 1] = 115;
      out[o + 2] = 22;
      out[o + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
}

function StrategyMiniTile({
  snapshot,
  isChampion,
  isSelected,
  highlightGaps,
  running,
  onSelect
}: {
  snapshot: BlackAreaFillStrategySnapshot;
  isChampion: boolean;
  isSelected: boolean;
  highlightGaps: boolean;
  running: boolean;
  onSelect(): void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !snapshot.preview) return;
    drawPreviewFrame(canvas, snapshot.preview, highlightGaps);
  }, [highlightGaps, snapshot.preview]);

  const coveragePct = Math.round(snapshot.coveredRatio * 1000) / 10;
  const phaseKey = snapshot.phase1Saturated && snapshot.coveredRatio < snapshot.targetCoverage - 0.0005
    ? 'extra.blackAreaFill.phaseShort.limit'
    : snapshot.phase === 'cover'
      ? 'extra.blackAreaFill.phaseShort.cover'
      : snapshot.phase === 'optimize-deterministic'
        ? 'extra.blackAreaFill.phaseShort.optimizeDeterministic'
        : 'extra.blackAreaFill.phaseShort.optimizeSearch';

  const reducedDelta =
    snapshot.phase1LayerCount != null && snapshot.phase1LayerCount > snapshot.bestLayerCount
      ? `${snapshot.phase1LayerCount}→${snapshot.bestLayerCount}`
      : formatNumber(snapshot.bestLayerCount);

  return (
    <button
      type="button"
      data-testid={`black-fill-strategy-card-${snapshot.strategy}`}
      data-selected={isSelected ? 'true' : 'false'}
      onClick={onSelect}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        padding: 6,
        borderRadius: 6,
        textAlign: 'left',
        cursor: 'pointer',
        background: isSelected ? 'rgba(14, 46, 66, 0.92)' : 'rgba(8, 18, 26, 0.85)',
        border: isSelected
          ? '1.5px solid #38bdf8'
          : isChampion
            ? '1px solid rgba(251, 191, 36, 0.65)'
            : '1px solid rgba(148, 163, 184, 0.22)',
        color: 'inherit'
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 4,
          fontSize: 11,
          lineHeight: 1.2
        }}
      >
        <strong style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {t(`extra.blackAreaFill.strategy.${snapshot.strategy}` as never)}
        </strong>
        {isChampion ? (
          <span
            data-testid="black-fill-champion-badge"
            style={{
              padding: '1px 5px',
              borderRadius: 4,
              fontSize: 10,
              fontWeight: 700,
              background: 'rgba(251, 191, 36, 0.2)',
              color: '#fbbf24',
              border: '1px solid rgba(251, 191, 36, 0.5)',
              flexShrink: 0
            }}
          >
            {t('extra.blackAreaFill.championBadge')}
          </span>
        ) : null}
      </div>

      <div
        style={{
          width: '100%',
          height: 102,
          borderRadius: 4,
          background: '#060f16',
          border: '1px solid rgba(56, 189, 248, 0.16)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden'
        }}
      >
        <canvas
          ref={canvasRef}
          data-testid={`black-fill-preview-canvas-${snapshot.strategy}`}
          style={{
            maxWidth: '100%',
            maxHeight: '100%',
            objectFit: 'contain',
            imageRendering: 'pixelated',
            display: snapshot.preview ? 'block' : 'none'
          }}
        />
        {!snapshot.preview ? (
          <span style={{ fontSize: 11, opacity: 0.55 }}>
            {snapshot.error ? 'ERR' : '...'}
          </span>
        ) : null}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontSize: 11,
          opacity: 0.92
        }}
      >
        <strong style={{ color: coveragePct >= 99.95 ? '#4ade80' : undefined }}>
          {coveragePct}%
        </strong>
        <span>{reducedDelta}</span>
        <span style={{ fontSize: 10, opacity: 0.72 }}>
          {running ? t(phaseKey as never) : `${Math.floor(snapshot.elapsedMs / 1000)}s`}
        </span>
      </div>
    </button>
  );
}

export function BlackAreaFillPreviewGrid({
  snapshots,
  championId,
  activeStrategyId,
  autoFollowChampion,
  running,
  onSelectStrategy,
  onToggleAutoChampion
}: BlackAreaFillPreviewGridProps) {
  const [highlightGaps, setHighlightGaps] = useState(true);
  const activeSnap = snapshots[activeStrategyId];
  const elapsedSec = Math.max(0, Math.floor((activeSnap?.elapsedMs ?? 0) / 1000));

  return (
    <div
      className="extra-section"
      data-testid="black-fill-preview-grid"
      style={{
        borderTop: '1px solid rgba(148, 163, 184, 0.2)',
        paddingTop: 10
      }}
    >
      <div className="extra-section-head" style={{ alignItems: 'center', gap: 6 }}>
        <strong>{t('extra.blackAreaFill.previewGridTitle')}</strong>
        <button
          type="button"
          data-testid="black-fill-auto-champion"
          onClick={onToggleAutoChampion}
          style={{
            fontSize: 11,
            padding: '2px 7px',
            borderRadius: 4,
            cursor: 'pointer',
            background: autoFollowChampion ? 'rgba(56, 189, 248, 0.2)' : 'transparent',
            border: autoFollowChampion
              ? '1px solid rgba(56, 189, 248, 0.7)'
              : '1px solid rgba(148, 163, 184, 0.35)',
            color: autoFollowChampion ? '#7dd3fc' : 'inherit'
          }}
        >
          {t('extra.blackAreaFill.autoFollowChampion')}
        </button>
      </div>

      <div
        style={{
          marginTop: 8,
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 8
        }}
      >
        {BLACK_AREA_FILL_STRATEGIES.map((strategy) => (
          <StrategyMiniTile
            key={strategy}
            snapshot={snapshots[strategy]}
            isChampion={championId === strategy}
            isSelected={activeStrategyId === strategy}
            highlightGaps={highlightGaps}
            running={running}
            onSelect={() => onSelectStrategy(strategy)}
          />
        ))}
      </div>

      <div
        style={{
          marginTop: 8,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontSize: 12,
          gap: 8
        }}
      >
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input
            type="checkbox"
            data-testid="black-fill-highlight-gaps"
            checked={highlightGaps}
            onChange={(e) => setHighlightGaps(e.target.checked)}
          />
          <span>{t('extra.blackAreaFill.highlightGaps')}</span>
        </label>
        <span style={{ opacity: 0.78 }}>
          {t('extra.blackAreaFill.elapsed')}: <strong>{elapsedSec}s</strong>
        </span>
      </div>
    </div>
  );
}
