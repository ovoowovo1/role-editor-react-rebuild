import { useState, type FormEvent } from 'react';
import { t } from '../i18n';
import {
  computePngOutputDimensions,
  type PngExportBackground,
  type PngExportMode,
  type PngExportScale
} from '../lib/stage/pngExportMath';
import { Modal } from './ui/Modal';

export interface ExportPngDialogProps {
  open: boolean;
  exporting?: boolean;
  isSoloActive?: boolean;
  onExport(options: {
    mode: PngExportMode;
    scale: PngExportScale;
    background: PngExportBackground;
    trimTransparent: boolean;
  }): void;
  onClose(): void;
}

const SCALES: readonly PngExportScale[] = [1, 2, 4];

export function ExportPngDialog({ open, exporting = false, isSoloActive = false, onExport, onClose }: ExportPngDialogProps) {
  const [mode, setMode] = useState<PngExportMode>('single');
  const [scale, setScale] = useState<PngExportScale>(2);
  const [background, setBackground] = useState<PngExportBackground>('transparent');
  const [trimTransparent, setTrimTransparent] = useState(true);

  const dims = computePngOutputDimensions(mode, scale, background);
  const sizeLabel = `${dims.width} × ${dims.height} px`;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (exporting) return;
    onExport({ mode, scale, background, trimTransparent });
  };

  return (
    <Modal
      open={open}
      dismissDisabled={exporting}
      onClose={onClose}
      title={t('exportPng.title')}
      subtitle={t('exportPng.subtitle')}
      closeLabel={t('exportPng.close')}
      titleId="export-png-dialog-title"
      footer={(
        <>
          <button type="button" className="button button--secondary" disabled={exporting} onClick={onClose}>
            {t('exportPng.cancel')}
          </button>
          <button
            type="submit"
            form="export-png-form"
            className="button button--primary"
            data-testid="export-png-submit-button"
            disabled={exporting}
          >
            {exporting ? t('exportPng.exporting') : t('exportPng.submit')}
          </button>
        </>
      )}
    >
      <form id="export-png-form" className="dialog-form" onSubmit={handleSubmit}>
        <label className="dialog-field">
          <span>{t('exportPng.mode')}</span>
          <select
            data-testid="export-png-mode-select"
            value={mode}
            disabled={exporting}
            onChange={(event) => setMode(event.target.value as PngExportMode)}
          >
            <option value="single">{t('exportPng.modeSingle')}</option>
            <option value="showcase">{t('exportPng.modeShowcase')}</option>
          </select>
        </label>

        <label className="dialog-field">
          <span>{t('exportPng.scale')}</span>
          <select
            data-testid="export-png-scale-select"
            value={scale}
            disabled={exporting}
            onChange={(event) => setScale(Number(event.target.value) as PngExportScale)}
          >
            {SCALES.map((value) => (
              <option key={value} value={value}>
                {value}x ({256 * value}px)
              </option>
            ))}
          </select>
        </label>

        <label className="dialog-field">
          <span>{t('exportPng.background')}</span>
          <select
            data-testid="export-png-bg-select"
            value={background}
            disabled={exporting}
            onChange={(event) => setBackground(event.target.value as PngExportBackground)}
          >
            <option value="transparent">{t('exportPng.bgTransparent')}</option>
            <option value="dark">{t('exportPng.bgDark')}</option>
          </select>
        </label>

        {mode === 'single' && background === 'transparent' ? (
          <label className="dialog-choice">
            <input
              type="checkbox"
              data-testid="export-png-trim-checkbox"
              checked={trimTransparent}
              disabled={exporting}
              onChange={(event) => setTrimTransparent(event.target.checked)}
            />
            <span>{t('exportPng.trim')}</span>
          </label>
        ) : null}

        {isSoloActive ? (
          <small className="form-hint" data-testid="export-png-solo-notice">{t('exportPng.soloNotice')}</small>
        ) : null}

        <small className="form-hint">{t('exportPng.sizeHint', { size: sizeLabel })}</small>
      </form>
    </Modal>
  );
}
