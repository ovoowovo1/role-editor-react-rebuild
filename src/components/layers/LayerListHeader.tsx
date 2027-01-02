import { t } from '../../i18n';

export interface LayerListHeaderProps {
  layerCount: number;
  groupCount: number;
  canGroupSelected: boolean;
  isSoloActive: boolean;
  soloCount: number;
  hasAnyLocked: boolean;
  lockedCount: number;
  onGroupSelected(): void;
  onOpenSelectItems(): void;
  onClearAllSolo?(): void;
  onUnlockAllLayers?(): void;
}

export function LayerListHeader({
  layerCount,
  groupCount,
  canGroupSelected,
  isSoloActive,
  soloCount,
  hasAnyLocked,
  lockedCount,
  onGroupSelected,
  onOpenSelectItems,
  onClearAllSolo,
  onUnlockAllLayers
}: LayerListHeaderProps) {
  return (
    <>
      <div className="layer-list-title">
        <strong>{t('layers.title')}</strong>
        <span>{layerCount}</span>
      </div>
      <div className="layer-tools">
        <button type="button" data-testid="group-selected-button" disabled={!canGroupSelected} onClick={onGroupSelected} title={t('layers.groupTitle')}>
          {t('layers.group')}
        </button>
        <button type="button" onClick={onOpenSelectItems} title={t('layers.selectTitle')}>
          {t('layers.select')}
        </button>
        <small>{groupCount ? t('layers.hintGroups', { count: groupCount, plural: groupCount === 1 ? '' : 's' }) : t('layers.hintNoGroups')}</small>
      </div>
      {isSoloActive || hasAnyLocked ? (
        <div className="layer-view-banner" role="status" aria-live="polite">
          {isSoloActive ? (
            <div className="layer-view-banner-item solo">
              <span>{t('layers.soloActiveCount', { count: soloCount })}</span>
              <button type="button" data-testid="clear-all-solo-button" onClick={onClearAllSolo}>
                {t('layers.clearAllSolo')}
              </button>
            </div>
          ) : null}
          {hasAnyLocked ? (
            <div className="layer-view-banner-item lock">
              <span>{t('layers.lockedCount', { count: lockedCount })}</span>
              <button type="button" data-testid="unlock-all-layers-button" onClick={onUnlockAllLayers}>
                {t('layers.unlockAll')}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
