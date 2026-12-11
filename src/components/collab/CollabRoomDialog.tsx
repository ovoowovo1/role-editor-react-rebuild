import { useEffect, useState, type FormEvent } from 'react';
import { t } from '../../i18n';
import type {
  CollabPeerProfile,
  CollabRoomState,
  CollabTransportMode,
  CreateRoomOptions,
  JoinRoomOptions
} from '../../types/collab';
import { COLLAB_PEER_COLORS, buildCollabShareUrl } from '../../hooks/useCollabSession';

interface CollabRoomDialogProps {
  open: boolean;
  state: CollabRoomState;
  onClose(): void;
  onCreateRoom(options: CreateRoomOptions): Promise<string | null>;
  onJoinRoom(options: JoinRoomOptions): Promise<void>;
  onSubmitPassword(password: string): Promise<boolean>;
  onUpdateProfile(profile: Partial<CollabPeerProfile>): void;
  onCopyLink(): void;
  onLeaveRoom(): void;
}

export function CollabRoomDialog({
  open,
  state,
  onClose,
  onCreateRoom,
  onJoinRoom,
  onSubmitPassword,
  onUpdateProfile,
  onCopyLink,
  onLeaveRoom
}: CollabRoomDialogProps) {
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [nickname, setNickname] = useState(state.profile.name);
  const [color, setColor] = useState(state.profile.color);
  const [createPassword, setCreatePassword] = useState('');
  const [transportMode, setTransportMode] = useState<CollabTransportMode>('websocket');
  const [joinInput, setJoinInput] = useState('');
  const [joinPassword, setJoinPassword] = useState('');
  const [unlockPassword, setUnlockPassword] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setNickname(state.profile.name);
    setColor(state.profile.color);
  }, [open, state.profile.color, state.profile.name]);

  if (!open) return null;

  const isAuthRequired = state.status === 'auth-required' && Boolean(state.roomId);
  const isConnected = state.status === 'connected' && Boolean(state.roomId);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    onUpdateProfile({ name: nickname, color });
    try {
      const roomId = await onCreateRoom({
        password: createPassword.trim() || undefined,
        transportMode
      });
      if (roomId) {
        setCreatePassword('');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleJoin = async (event: FormEvent) => {
    event.preventDefault();
    if (!joinInput.trim()) return;
    setBusy(true);
    onUpdateProfile({ name: nickname, color });
    try {
      await onJoinRoom({
        roomId: joinInput.trim(),
        password: joinPassword.trim() || undefined
      });
      setJoinPassword('');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (event: FormEvent) => {
    event.preventDefault();
    if (!unlockPassword.trim()) return;
    setBusy(true);
    try {
      const ok = await onSubmitPassword(unlockPassword.trim());
      if (ok) {
        setUnlockPassword('');
        onClose();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isAuthRequired) onClose();
      }}
    >
      <div
        className="modal-card collab-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="collab-dialog-title"
        data-testid="collab-dialog"
      >
        <div className="modal-header">
          <h2 id="collab-dialog-title">{t('collab.dialogTitle')}</h2>
          <button type="button" className="modal-close" onClick={onClose} aria-label={t('insert.cancel')}>
            ×
          </button>
        </div>

        {isAuthRequired ? (
          <form className="collab-form" onSubmit={handleUnlock} data-testid="collab-password-form">
            <p className="collab-hint">{t('collab.passwordPromptHint', { roomId: state.roomId ?? '' })}</p>
            <label className="collab-field">
              <span>{t('collab.passwordLabel')}</span>
              <input
                type="password"
                value={unlockPassword}
                autoFocus
                placeholder={t('collab.passwordPlaceholder')}
                data-testid="collab-unlock-password-input"
                onChange={(event) => setUnlockPassword(event.target.value)}
              />
            </label>
            {state.errorMessage ? (
              <p className="collab-error" data-testid="collab-error-message">
                {state.errorMessage}
              </p>
            ) : null}
            <div className="collab-dialog-actions">
              <button type="button" className="primary-button subtle" onClick={onLeaveRoom}>
                {t('collab.leave')}
              </button>
              <button
                type="submit"
                className="primary-button"
                disabled={busy || !unlockPassword.trim()}
                data-testid="collab-unlock-submit"
              >
                {t('collab.unlockJoin')}
              </button>
            </div>
          </form>
        ) : isConnected && state.roomId ? (
          <div className="collab-form" data-testid="collab-connected-summary">
            <p className="collab-hint">{t('collab.shareRoomHint')}</p>
            <label className="collab-field">
              <span>{t('collab.roomLinkLabel')}</span>
              <input
                type="text"
                readOnly
                value={buildCollabShareUrl(state.roomId, state.transportMode)}
                data-testid="collab-share-url-input"
                onFocus={(event) => event.currentTarget.select()}
              />
            </label>
            <div className="collab-dialog-actions">
              <button type="button" className="primary-button" onClick={onCopyLink}>
                {t('collab.copyLink')}
              </button>
              <button
                type="button"
                className="primary-button subtle"
                onClick={() => {
                  onLeaveRoom();
                  onClose();
                }}
              >
                {t('collab.leave')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="collab-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'create'}
                className={tab === 'create' ? 'active' : ''}
                data-testid="collab-tab-create"
                onClick={() => setTab('create')}
              >
                {t('collab.createTab')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'join'}
                className={tab === 'join' ? 'active' : ''}
                data-testid="collab-tab-join"
                onClick={() => setTab('join')}
              >
                {t('collab.joinTab')}
              </button>
            </div>

            <div className="collab-profile-row">
              <label className="collab-field">
                <span>{t('collab.nicknameLabel')}</span>
                <input
                  type="text"
                  value={nickname}
                  maxLength={24}
                  data-testid="collab-dialog-nickname"
                  onChange={(event) => setNickname(event.target.value)}
                />
              </label>
              <div className="collab-color-swatches">
                {COLLAB_PEER_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    className={`collab-color-swatch ${color === swatch ? 'active' : ''}`}
                    style={{ backgroundColor: swatch }}
                    aria-label={swatch}
                    onClick={() => setColor(swatch)}
                  />
                ))}
              </div>
            </div>

            {tab === 'create' ? (
              <form className="collab-form" onSubmit={handleCreate}>
                <label className="collab-field">
                  <span>{t('collab.optionalPasswordLabel')}</span>
                  <input
                    type="password"
                    value={createPassword}
                    placeholder={t('collab.optionalPasswordPlaceholder')}
                    data-testid="collab-create-password-input"
                    onChange={(event) => setCreatePassword(event.target.value)}
                  />
                </label>

                <label className="collab-checkbox">
                  <input
                    type="checkbox"
                    checked={transportMode === 'local'}
                    data-testid="collab-local-mode-checkbox"
                    onChange={(event) => setTransportMode(event.target.checked ? 'local' : 'websocket')}
                  />
                  <span>{t('collab.localModeLabel')}</span>
                </label>

                {state.errorMessage ? (
                  <p className="collab-error" data-testid="collab-error-message">
                    {state.errorMessage}
                  </p>
                ) : null}

                <div className="collab-dialog-actions">
                  <button type="button" className="primary-button subtle" onClick={onClose}>
                    {t('insert.cancel')}
                  </button>
                  <button
                    type="submit"
                    className="primary-button"
                    disabled={busy}
                    data-testid="collab-create-submit"
                  >
                    {t('collab.createSubmit')}
                  </button>
                </div>
              </form>
            ) : (
              <form className="collab-form" onSubmit={handleJoin}>
                <label className="collab-field">
                  <span>{t('collab.roomIdOrUrlLabel')}</span>
                  <input
                    type="text"
                    value={joinInput}
                    placeholder={t('collab.roomIdOrUrlPlaceholder')}
                    data-testid="collab-join-input"
                    onChange={(event) => setJoinInput(event.target.value)}
                  />
                </label>
                <label className="collab-field">
                  <span>{t('collab.optionalPasswordLabel')}</span>
                  <input
                    type="password"
                    value={joinPassword}
                    placeholder={t('collab.passwordPlaceholder')}
                    data-testid="collab-join-password-input"
                    onChange={(event) => setJoinPassword(event.target.value)}
                  />
                </label>
                {state.errorMessage ? (
                  <p className="collab-error" data-testid="collab-error-message">
                    {state.errorMessage}
                  </p>
                ) : null}
                <div className="collab-dialog-actions">
                  <button type="button" className="primary-button subtle" onClick={onClose}>
                    {t('insert.cancel')}
                  </button>
                  <button
                    type="submit"
                    className="primary-button"
                    disabled={busy || !joinInput.trim()}
                    data-testid="collab-join-submit"
                  >
                    {t('collab.joinSubmit')}
                  </button>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </div>
  );
}
