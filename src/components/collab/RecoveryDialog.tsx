import { useEffect, useState } from 'react';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { t, useLocale } from '../../i18n';
import { type RecoveryChange, recoveryPreview, restoreField } from '../../lib/collab/recoveryChanges';
import { type RecoveryEntry, readRecovery } from '../../lib/collab/recoveryStore';
import type { RoleDocument } from '../../types/role';
import { Modal } from '../ui/Modal';

interface Props {
  room: string;
  role: RoleDocument;
  roleRef: { current: RoleDocument };
  lockedLayerIds: ReadonlySet<string>;
  lockedGroupIds: ReadonlySet<string>;
  canEdit(): boolean;
  commit(role: RoleDocument): void;
  onClose(): void;
}

const PAGE = 25;
const display = (value: unknown) => JSON.stringify(value) ?? '—';

export default function RecoveryDialog(props: Props) {
  const { room, onClose } = props;
  // Keep the displayed comparison stable while peers continue editing.
  const [role, setPreview] = useState(props.role);
  useLocale();
  const [entries, setEntries] = useState<RecoveryEntry[]>();
  const [error, setError] = useState(false);
  const [index, select] = useState(0);
  const [start, setStart] = useState(0);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    let active = true;
    readRecovery(room).then(
      rows => {
        if (active) setEntries(rows);
      },
      () => {
        if (active) setError(true);
      }
    );
    return () => {
      active = false;
    };
  }, [room]);

  const changes = entries?.[index]?.changes ?? [];
  function locked(change: RecoveryChange) {
    if (change.target === 'group') return props.lockedGroupIds.has(change.id);
    if (change.target === 'layer') return props.lockedLayerIds.has(change.id);
    return change.target === 'head' && props.lockedLayerIds.has(HEAD_LAYER_ID);
  }

  function apply(change: RecoveryChange, expected: unknown, value: unknown) {
    const current = props.roleRef.current;
    const next = props.canEdit() && !locked(change) && current === role ? restoreField(current, change, expected, value) : null;
    if (!next) {
      setPreview(current);
      setStale(true);
      return;
    }
    props.commit(next);
    onClose();
  }

  return (
    <Modal open title={t('collab.recovery')} onClose={onClose} closeLabel={t('collab.recoveryClose')} size="medium" testId="recovery-dialog">
      {error ? (
        <p role="alert">{t('collab.recoveryReadError')}</p>
      ) : !entries ? (
        '…'
      ) : !entries.length ? (
        t('collab.recoveryEmpty')
      ) : (
        <>
          <p>{t('collab.recoveryNotice')}</p>
          <select
            data-testid="recovery-entry"
            aria-label={t('collab.recovery')}
            value={index}
            onChange={event => {
              select(Number(event.target.value));
              setStart(0);
              setStale(false);
            }}
          >
            {entries.map((entry, i) => (
              <option key={entry.operation} value={i}>
                {new Date(entry.created).toLocaleString()} · {entry.changes[0].field} ({entry.changes.length}) · {entry.source}
              </option>
            ))}
          </select>
          {stale && <p role="alert">{t('collab.recoveryStale')}</p>}
          {changes.slice(start, start + PAGE).map(change => {
            const target = recoveryPreview(role, change);
            const expected = target && Reflect.get(target, change.field);
            return (
              <section key={`${change.target}:${change.id}:${change.field}`} style={{ overflowWrap: 'anywhere', marginBlock: '1rem' }}>
                <strong>
                  {change.target} {change.id} · {change.field}
                </strong>
                <div>
                  {display(change.before)} → {display(change.after)}
                </div>
                {!target || locked(change) ? (
                  <small>{t('collab.recoveryReadOnly')}</small>
                ) : (
                  <>
                    <div>
                      {t('collab.recoveryCurrent')} {display(expected)}
                    </div>
                    {(['before', 'after'] as const).map(side => (
                      <button
                        type="button"
                        className="primary-button subtle"
                        key={side}
                        data-testid={`recover-${change.field}-${side}`}
                        disabled={expected === change[side]}
                        onClick={() => apply(change, expected, change[side])}
                      >
                        {side === 'before' ? t('collab.recoveryApplyBefore') : t('collab.recoveryApplyAfter')}
                      </button>
                    ))}
                  </>
                )}
              </section>
            );
          })}
          {changes.length > PAGE && (
            <>
              <button type="button" disabled={!start} onClick={() => setStart(start - PAGE)}>
                {t('collab.recoveryPreviousPage')}
              </button>
              <button type="button" disabled={start + PAGE >= changes.length} onClick={() => setStart(start + PAGE)}>
                {t('collab.recoveryNextPage')}
              </button>
            </>
          )}
        </>
      )}
    </Modal>
  );
}
