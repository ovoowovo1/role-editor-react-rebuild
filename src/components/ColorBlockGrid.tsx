import { memo, useMemo, type CSSProperties } from 'react';
import { t, useLocale } from '../i18n';
import { findOptionByCode } from '../mock/options';
import type { ColorBlockPreset } from '../mock/colorBlocks';
import { AssetPreview } from './AssetPreview';

interface ColorBlockGridProps {
  presets: ColorBlockPreset[];
  loading?: boolean;
  error?: string | null;
  onPick(preset: ColorBlockPreset): void;
}

export const ColorBlockGrid = memo(function ColorBlockGrid({ presets, loading = false, error, onPick }: ColorBlockGridProps) {
  useLocale();
  const previewOptionsByPreset = useMemo(
    () =>
      new Map(
        presets.map((preset) => {
          const unique: NonNullable<ReturnType<typeof findOptionByCode>>[] = [];
          const seen = new Set<string>();
          for (const item of preset.deco) {
            const option = findOptionByCode('deco', item.c);
            if (!option || seen.has(option.code)) continue;
            seen.add(option.code);
            unique.push(option);
            if (unique.length === 4) break;
          }
          return [preset.id, unique] as const;
        })
      ),
    [presets]
  );

  return (
    <section className="choice-list" aria-label={t('colorBlock.choices')}>
      <div className="choice-list-header">
        <strong>{t('colorBlock.title')}</strong>
        <span>{loading ? t('colorBlock.loading') : t('colorBlock.count', { count: presets.length })}</span>
      </div>
      {error ? <div className="choice-empty-state">{error}</div> : null}
      <div className="color-block-grid">
        {presets.map((preset) => {
          const previewOptions = previewOptionsByPreset.get(preset.id) ?? [];
          return (
            <button
              type="button"
              key={preset.id}
              className="choice-block color-block-choice"
              title={`${preset.label} (${t('colorBlock.decoCount', { count: preset.deco.length })})`}
              onClick={() => onPick(preset)}
            >
              <span
                className="color-block-swatch"
                style={{ '--color-block-swatch': preset.color } as CSSProperties}
              />
              <span className="color-block-preview-row">
                {previewOptions.map((option) => (
                  <AssetPreview key={option.id} option={option} size={18} />
                ))}
              </span>
              <span className="choice-label">{preset.label}</span>
              <small className="asset-source-badge">{t('colorBlock.decoCount', { count: preset.deco.length })}</small>
            </button>
          );
        })}
      </div>
    </section>
  );
});
