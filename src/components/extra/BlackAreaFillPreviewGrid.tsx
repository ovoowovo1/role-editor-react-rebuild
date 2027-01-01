import { useEffect, useRef, useState } from 'react';
import { t } from '../../i18n';
import type { BlackFillV2Progress, BlackFillV2Result } from '../../lib/conversion/black-fill-v2/types';
import { formatNumber } from './extraPanelModels';

export function FillStats({ result }: { result: BlackFillV2Result }) {
  return (
    <div className="extra-stats" data-testid="black-fill-stats">
      <div>
        <span>{t('extra.blackAreaFill.originalLayers')}</span>
        <strong data-testid="black-fill-original-layers">{formatNumber(result.originalLayerCount)}</strong>
      </div>
      <div>
        <span>{t('extra.blackAreaFill.statLayers')}</span>
        <strong data-testid="black-fill-stat-layers">{formatNumber(result.decorations.length)}</strong>
      </div>
      <div>
        <span>{t('extra.blackAreaFill.savedLayers')}</span>
        <strong data-testid="black-fill-saved-layers">{formatNumber(result.originalLayerCount - result.decorations.length)}</strong>
      </div>
      <div>
        <span>{t(result.white ? 'extra.whiteFill.coverage' : 'extra.blackAreaFill.statCoverage')}</span>
        <strong data-testid="black-fill-stat-coverage">
          {result.verification ? Math.floor(result.coveredRatio * 1_000_000) / 10_000 : Math.floor(result.coveredRatio * 1000) / 10}%
        </strong>
      </div>
      <div>
        <span>{t('extra.blackAreaFill.statOutsideSpill')}</span>
        <strong data-testid="black-fill-stat-spill">{result.spillSamples} px</strong>
      </div>
      <div>
        <span>{t(result.white ? 'extra.whiteFill.leak' : 'extra.blackAreaFill.statNonBlackLeak')}</span>
        <strong data-testid="black-fill-stat-leak">
          {result.leakSamples > 0 && result.leakRatio < 0.000005 ? '<0.001' : (result.leakRatio * 100).toFixed(3)}% ({formatNumber(result.leakSamples)})
        </strong>
      </div>
      {!result.white && (
        <div>
          <span>{t('extra.blackAreaFill.v2.visible')}</span>
          <strong data-testid="black-fill-stat-visible">{formatNumber(result.visibleColorSamples ?? result.leakSamples)}</strong>
        </div>
      )}
      <div>
        <span>{t('extra.blackAreaFill.v2.exposure')}</span>
        <strong>{formatNumber(result.exposedSamples)}</strong>
      </div>
      {result.white && result.lineLength !== undefined && (
        <div>
          <span>{t('extra.whiteFill.seam')}</span>
          <strong>{result.lineLength.toFixed(2)}</strong>
        </div>
      )}
      {result.lineCount !== undefined && (
        <div>
          <span>{t('extra.blackAreaFill.v52.lines')}</span>
          <strong>{formatNumber(result.lineCount)}</strong>
        </div>
      )}
      {result.referenceLayerCount !== undefined && (
        <div>
          <span>{t('extra.blackAreaFill.v3.comparison')}</span>
          <strong data-testid="black-fill-comparison">{formatNumber(result.referenceLayerCount - result.decorations.length)}</strong>
        </div>
      )}
    </div>
  );
}

export function BlackAreaFillPreview({ progress }: { progress: BlackFillV2Progress }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [highlight, setHighlight] = useState(true);
  const { best, diagnostic, phase, layouts, elapsedMs } = progress;
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !diagnostic) return;
    const { width, height, cells } = diagnostic;
    const stride = Math.max(1, Math.ceil(Math.max(width, height) / 768));
    canvas.width = Math.ceil(width / stride);
    canvas.height = Math.ceil(height / stride);
    const frame = ctx.createImageData(canvas.width, canvas.height);
    const palette = [
      [13, 27, 38],
      highlight ? [239, 68, 68] : [100, 116, 139],
      best?.white ? [255, 255, 255] : [0, 0, 0],
      [249, 115, 22],
      [217, 70, 239],
      [250, 220, 36]
    ];
    for (let i = 0; i < canvas.width * canvas.height; i++) {
      const code = cells[Math.floor(i / canvas.width) * stride * width + (i % canvas.width) * stride];
      frame.data.set(palette[!highlight && code >= 4 ? 1 : code], i * 4);
      frame.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(frame, 0, 0);
  }, [diagnostic, highlight, best?.white]);

  return (
    <div className="extra-section" data-testid="black-fill-v2-preview">
      <div className="extra-section-head">
        <strong>
          {best?.white && phase !== 'compact' ? t('extra.whiteFill.search') : t(`extra.blackAreaFill.v2.${phase}`)}
          {progress.precision?.paused ? ` · ${t('extra.blackAreaFill.pausedBadge')}` : ''}
        </strong>
        <span>{Math.floor(elapsedMs / 1000)} s</span>
      </div>
      {progress.precision?.autoCompacted && (
        <p className="extra-hint" data-testid="black-fill-auto-compacted">
          {t('extra.blackAreaFill.autoCompactedNotice')}
        </p>
      )}
      <p className="extra-hint">{t('extra.blackAreaFill.v2.layouts', { count: formatNumber(layouts) })}</p>
      <strong>{t(best ? 'extra.blackAreaFill.v2.best' : 'extra.blackAreaFill.v2.pending')}</strong>
      {best?.verification && (
        <p className="extra-hint" data-testid="fill-verified-samples">
          8× · {formatNumber(best.verification.covered)} / {formatNumber(best.verification.total)}
        </p>
      )}
      <canvas
        ref={ref}
        hidden={!diagnostic}
        aria-label={t('extra.blackAreaFill.previewTitle')}
        style={{ width: '100%', maxHeight: 180, objectFit: 'contain', imageRendering: 'pixelated' }}
      />
      <label className="extra-hint">
        <input type="checkbox" data-testid="black-fill-highlight-gaps" checked={highlight} onChange={e => setHighlight(e.target.checked)} />{' '}
        {t('extra.blackAreaFill.highlightGaps')}
      </label>
      <p className="extra-hint">{t(best?.white ? 'extra.whiteFill.legend' : 'extra.blackAreaFill.v2.legend')}</p>
      {best && <FillStats result={best} />}
    </div>
  );
}
