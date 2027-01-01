import { t } from '../../i18n';
import type { MultiDumpContainmentResult } from '../../lib/conversion/blackAreaFillGeometry';
import { type BlackAreaFillDraft, type BlackAreaFillZone, withDumpDrafts } from '../../types/blackAreaFill';
import type { PinOutlineDraft, PinOutlineDraftChangeOptions, PinOutlineInteractionMode } from '../../types/pinOutline';
import { PinStageModeButtons } from './PinDraftControls';

let nextEmptyDumpKeyId = 1;
const emptyDumpKeyMap = new WeakMap<object, number>();
function getDumpDraftKey(draft: { pins: { id: string }[] }): string {
  if (draft.pins.length > 0) return `dump-pin-${draft.pins[0].id}`;
  let id = emptyDumpKeyMap.get(draft);
  if (id === undefined) {
    id = nextEmptyDumpKeyId++;
    emptyDumpKeyMap.set(draft, id);
  }
  return `dump-empty-${id}`;
}

interface BlackAreaFillZoneEditorProps {
  camp: string | undefined;
  useWhite: boolean;
  whiteCamp: 'third' | 'royal' | undefined;
  running: boolean;
  mode: PinOutlineInteractionMode;
  draft: BlackAreaFillDraft;
  dumpDrafts: PinOutlineDraft[];
  activeDumpIndex: number;
  activeDraft: PinOutlineDraft;
  containment: MultiDumpContainmentResult;
  onUseWhiteChange(value: boolean): void;
  onModeChange(mode: PinOutlineInteractionMode): void;
  onDraftChange(draft: BlackAreaFillDraft, options?: PinOutlineDraftChangeOptions): void;
  onActiveZoneChange(zone: BlackAreaFillZone): void;
  onDeleteSelectedPin(): void;
  onClearZone(zone: BlackAreaFillZone): void;
  onAddDumpZone?(): void;
  onSelectDumpZone?(index: number): void;
  onRemoveDumpZone?(index: number): void;
  onClearAll(): void;
}

export function BlackAreaFillZoneEditor({
  camp,
  useWhite,
  whiteCamp,
  running,
  mode,
  draft,
  dumpDrafts,
  activeDumpIndex,
  activeDraft,
  containment,
  onUseWhiteChange,
  onModeChange,
  onDraftChange,
  onActiveZoneChange,
  onDeleteSelectedPin,
  onClearZone,
  onAddDumpZone,
  onSelectDumpZone,
  onRemoveDumpZone,
  onClearAll
}: BlackAreaFillZoneEditorProps) {
  const activeZone = draft.activeZone;
  const activeDumpDraft = dumpDrafts[activeDumpIndex];
  const dumpHasOutOfBounds = Boolean(containment.targetClosed && containment.hasOutOfBoundsDump);

  const handleAddDump = () => {
    if (onAddDumpZone) {
      onAddDumpZone();
      return;
    }
    const nextDumps = [...dumpDrafts, { pins: [], edgesByPinId: {}, selectedPinId: null, selectedEdgePinId: null }];
    onDraftChange(withDumpDrafts({ ...draft, activeZone: 'dump' }, nextDumps, nextDumps.length - 1));
  };

  const handleSelectDump = (idx: number) => {
    if (onSelectDumpZone) {
      onSelectDumpZone(idx);
      return;
    }
    onDraftChange(withDumpDrafts({ ...draft, activeZone: 'dump' }, dumpDrafts, idx));
  };

  const handleRemoveDump = (idx: number) => {
    if (onRemoveDumpZone) {
      onRemoveDumpZone(idx);
      return;
    }
    if (dumpDrafts.length > 1) {
      const nextDumps = dumpDrafts.filter((_, i) => i !== idx);
      const nextIdx = idx < activeDumpIndex ? activeDumpIndex - 1 : Math.min(activeDumpIndex, nextDumps.length - 1);
      onDraftChange(withDumpDrafts(draft, nextDumps, nextIdx));
    } else {
      onClearZone('dump');
    }
  };

  return (
    <>
      <div className="extra-section extra-section-first pin-outline-compact-block">
        {(camp === 'third' || camp === 'royal') && (
          <div className="extra-segmented">
            {[false, true].map(value => (
              <button
                key={String(value)}
                type="button"
                disabled={running}
                className={useWhite === value ? 'selected' : ''}
                aria-pressed={useWhite === value}
                onClick={() => onUseWhiteChange(value)}
              >
                {t(value ? 'extra.whiteFill.white' : 'extra.whiteFill.black')}
              </button>
            ))}
          </div>
        )}
        <div className="pin-outline-row">
          <strong>{t('extra.blackAreaFill.zoneTitle')}</strong>
        </div>
        <div className="extra-segmented" role="group" aria-label={t('extra.blackAreaFill.zoneTitle')}>
          <button
            type="button"
            className={activeZone === 'target' ? 'selected' : ''}
            aria-pressed={activeZone === 'target'}
            data-testid="black-fill-zone-target"
            disabled={running}
            onClick={() => onActiveZoneChange('target')}
          >
            <span aria-hidden="true" className="black-fill-zone-dot target" />
            {t(whiteCamp ? 'extra.whiteFill.zone.target' : 'extra.blackAreaFill.zone.target')} ({draft.target.pins.length})
          </button>
          <button
            type="button"
            className={activeZone === 'dump' ? 'selected' : ''}
            aria-pressed={activeZone === 'dump'}
            data-testid="black-fill-zone-dump"
            disabled={running}
            onClick={() => onActiveZoneChange('dump')}
          >
            <span aria-hidden="true" className="black-fill-zone-dot dump" />
            {t(whiteCamp ? 'extra.whiteFill.zone.dump' : 'extra.blackAreaFill.zone.dump')} ({activeDumpDraft.pins.length})
          </button>
        </div>
        <div className="black-fill-dump-list" data-testid="black-fill-dump-list">
          <div className="pin-outline-row">
            <strong>{t(whiteCamp ? 'extra.whiteFill.dumpListTitle' : 'extra.blackAreaFill.dumpListTitle')}</strong>
            <button type="button" className="primary-button subtle" data-testid="black-fill-dump-add" disabled={running} onClick={handleAddDump}>
              {t(whiteCamp ? 'extra.whiteFill.addDump' : 'extra.blackAreaFill.addDump')}
            </button>
          </div>
          <div className="black-fill-dump-items" role="list">
            {dumpDrafts.map((item, idx) => {
              const isSelected = activeZone === 'dump' && idx === activeDumpIndex;
              const res = containment.dumpResults[idx];
              const hasErr = Boolean(
                item.pins.length > 0 &&
                  (!res?.dumpClosed || res.outOfBoundsPinIds.size > 0 || res.outOfBoundsEdgePinIds.size > 0 || Object.keys(res.dumpEdgeErrors).length > 0)
              );
              return (
                <div key={getDumpDraftKey(item)} className="pin-outline-row black-fill-dump-row" role="listitem">
                  <button
                    type="button"
                    className={`primary-button subtle black-fill-dump-button${isSelected ? ' selected' : ''}${hasErr ? ' has-error' : ''}`}
                    data-testid={`black-fill-dump-item-${idx}`}
                    aria-pressed={isSelected}
                    disabled={running}
                    onClick={() => handleSelectDump(idx)}
                  >
                    <span>
                      <span aria-hidden="true" className="black-fill-zone-dot dump" />
                      {t('extra.blackAreaFill.dumpItem', { index: idx + 1 })}
                    </span>
                    <span>({item.pins.length})</span>
                  </button>
                  <button
                    type="button"
                    className="primary-button subtle"
                    data-testid={`black-fill-dump-remove-${idx}`}
                    aria-label={t('extra.blackAreaFill.removeDump')}
                    disabled={running || (dumpDrafts.length <= 1 && item.pins.length === 0)}
                    onClick={() => handleRemoveDump(idx)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        <details className="pin-outline-disclosure">
          <summary>{t('extra.pinOutline.helpSummary')}</summary>
          <p className="pin-outline-hint">{t(whiteCamp ? 'extra.whiteFill.zoneHint' : 'extra.blackAreaFill.zoneHint')}</p>
        </details>
        {activeZone === 'dump' && !containment.targetClosed ? (
          <p className="extra-message error" data-testid="black-fill-need-target-first">
            {t(whiteCamp ? 'extra.whiteFill.needTargetFirst' : 'extra.blackAreaFill.needTargetFirst')}
          </p>
        ) : null}
        {dumpHasOutOfBounds ? (
          <p className="extra-message error" data-testid="black-fill-out-of-bounds">
            {t(whiteCamp ? 'extra.whiteFill.outside' : 'extra.blackAreaFill.warning.dumpOutsideTarget')}
          </p>
        ) : null}
        {containment.hasUnclosedNonEmptyDump ? (
          <p className="extra-message error" data-testid="black-fill-dump-unclosed">
            {t('extra.blackAreaFill.warning.dumpUnclosed')}
          </p>
        ) : null}
      </div>

      <div className="extra-section pin-outline-compact-block">
        <div className="pin-outline-row">
          <strong>{t('extra.pinOutline.pinsTitle')}</strong>
          <span className="pin-outline-badge">{t('extra.pinOutline.pinCount', { count: activeDraft.pins.length })}</span>
        </div>
        <PinStageModeButtons mode={mode} testIdPrefix="black-fill-mode" disabled={running} includeAriaPressed onModeChange={onModeChange} />
        <div className="black-fill-mini-actions">
          <button type="button" className="primary-button subtle" disabled={running || activeDraft.pins.length === 0} onClick={onDeleteSelectedPin}>
            {t('extra.pinOutline.deletePin')}
          </button>
          <button type="button" className="primary-button subtle" disabled={running || activeDraft.pins.length === 0} onClick={() => onClearZone(activeZone)}>
            {t('extra.blackAreaFill.clearZone')}
          </button>
          <button
            type="button"
            className="primary-button subtle"
            disabled={running || (draft.target.pins.length === 0 && dumpDrafts.every(d => d.pins.length === 0))}
            onClick={onClearAll}
          >
            {t('extra.blackAreaFill.clearAll')}
          </button>
        </div>
      </div>
    </>
  );
}
