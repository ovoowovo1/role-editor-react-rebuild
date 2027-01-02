import { memo, useEffect, useState } from 'react';
import { t, useLocale } from '../i18n';
import { shouldUseActorPartRuntimePreview } from '../lib/runtime/actorPartPreviewPolicy';
import { getCachedAtlasTextureStatus, probeAtlasTextureUrl } from '../lib/runtime/atlasTextureAvailability';
import type { PartOption } from '../types/role';

interface AssetPreviewProps {
  option?: PartOption;
  size?: number;
  className?: string;
}

type RuntimePreviewState = {
  key: string;
  dataUrl: string | null;
};

function runtimePreviewKey(option: PartOption | undefined): string | null {
  if (!option) return null;
  if (!shouldUseActorPartRuntimePreview(option)) return null;
  const actorLibrary = option.actorLibrary;
  const frame = option.frame;
  if (!actorLibrary || frame == null) return null;
  return `${actorLibrary}:${frame}`;
}

type AtlasStatusState = {
  url: string;
  ok: boolean;
};

export const AssetPreview = memo(function AssetPreview({ option, size = 50, className = '' }: AssetPreviewProps) {
  useLocale();
  const atlasTextureUrl = option?.atlas?.texture;
  const cachedAtlasOk = atlasTextureUrl ? getCachedAtlasTextureStatus(atlasTextureUrl) : null;
  const [probedAtlas, setProbedAtlas] = useState<AtlasStatusState | null>(null);
  const [runtimePreview, setRuntimePreview] = useState<RuntimePreviewState | null>(null);
  const actorPreviewKey = runtimePreviewKey(option);

  useEffect(() => {
    if (!option || !actorPreviewKey) {
      setRuntimePreview(null);
      return;
    }
    let cancelled = false;
    void import('../lib/runtime/actorPartPreview')
      .then(({ loadActorPartPreview }) => loadActorPartPreview(option))
      .then(dataUrl => {
        if (!cancelled) setRuntimePreview({ key: actorPreviewKey, dataUrl });
      })
      .catch(() => {
        if (!cancelled) setRuntimePreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [actorPreviewKey, option]);

  useEffect(() => {
    if (!atlasTextureUrl || cachedAtlasOk !== null) return;
    let cancelled = false;
    probeAtlasTextureUrl(atlasTextureUrl).then(ok => {
      if (!cancelled) setProbedAtlas({ url: atlasTextureUrl, ok });
    });
    return () => {
      cancelled = true;
    };
  }, [atlasTextureUrl, cachedAtlasOk]);

  const atlasOk = cachedAtlasOk !== null ? cachedAtlasOk : atlasTextureUrl && probedAtlas?.url === atlasTextureUrl ? probedAtlas.ok : null;

  if (!option) return <span className={className}>?</span>;
  const activeRuntimePreview = runtimePreview?.key === actorPreviewKey ? runtimePreview : null;
  if (activeRuntimePreview?.dataUrl) return <img className={className} src={activeRuntimePreview.dataUrl} alt="" draggable={false} />;

  if (!option.atlas) {
    return <img className={className} src={option.icon} alt="" draggable={false} />;
  }

  if (atlasOk === false) {
    return (
      <span
        className={`atlas-preview atlas-preview--missing ${className}`}
        style={{ width: size, height: size }}
        role="img"
        title={t('asset.missingTexture')}
        aria-label={t('asset.missingLabel')}
      >
        ×
      </span>
    );
  }

  if (atlasOk === null) {
    return <span className={`atlas-preview atlas-preview--loading ${className}`} style={{ width: size, height: size }} aria-hidden />;
  }

  const frameScale = Math.min(size / option.atlas.width, size / option.atlas.height, 1.8);
  const frameWidth = option.atlas.width * frameScale;
  const frameHeight = option.atlas.height * frameScale;

  return (
    <span
      className={`atlas-preview ${className}`}
      style={{ width: size, height: size }}
      title={`${option.code} ${t('gaf.source', { texture: option.atlas.texture })}`}
    >
      <span
        className="atlas-preview-frame"
        style={{
          width: option.atlas.width,
          height: option.atlas.height,
          backgroundImage: `url(${option.atlas.texture})`,
          backgroundPosition: `-${option.atlas.x}px -${option.atlas.y}px`,
          transform: `translate(${(size - frameWidth) / 2}px, ${(size - frameHeight) / 2}px) scale(${frameScale})`
        }}
      />
    </span>
  );
});
