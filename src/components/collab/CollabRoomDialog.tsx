import { Modal } from '../ui/Modal';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { t, useLocale } from '../../i18n';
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
  departureNotice: string;
  state: CollabRoomState;
  onClose(): void;
  onCreateRoom(options: CreateRoomOptions): Promise<string | null>;
  onJoinRoom(options: JoinRoomOptions): Promise<void>;
  onSubmitPassword(password: string): Promise<boolean>;
  onUpdateProfile(profile: Partial<CollabPeerProfile>): void;
  onCopyLink(): void;
  onLeaveRoom(): void;
}

function formatCollabError(message: string | null): string | null {
  if (!message) return null;
  switch (message) {
    case 'Invalid room password':
      return t('collab.errorInvalidPassword');
    case 'Room not found':
      return t('collab.errorRoomNotFound');
    case 'Invalid room ID':
      return t('collab.errorInvalidRoomId');
    case 'Local room not found':
      return t('collab.errorLocalRoomNotFound');
    case 'Cannot restore local room data':
      return t('collab.errorCorruptLocalRoom');
    case 'Room has no initial document':
      return t('collab.errorNoInitialDocument');
    default:
      return message;
  }
}

export function CollabRoomDialog({
  open,
  departureNotice,
  state,
  onClose,
  onCreateRoom,
  onJoinRoom,
  onSubmitPassword,
  onUpdateProfile,
  onCopyLink,
  onLeaveRoom
}: CollabRoomDialogProps) {
  useLocale();
  const initialInput = useRef<HTMLInputElement>(null);
  const createTabRef = useRef<HTMLButtonElement>(null);
  const joinTabRef = useRef<HTMLButtonElement>(null);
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
  const isActiveRoom = Boolean(state.roomId) && (state.status === 'connected' || state.status === 'connecting' || state.status === 'reconnecting');
  const displayErrorMessage = formatCollabError(state.errorMessage);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const nextTab = tab === 'create' ? 'join' : 'create';
    setTab(nextTab);
    (nextTab === 'create' ? createTabRef : joinTabRef).current?.focus();
  };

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
    <Modal
      open={open}
      title={t('collab.dialogTitle')}
      titleId="collab-dialog-title"
      testId="collab-dialog"
      size="small"
      className="collab-dialog"
      initialFocusRef={initialInput}
      closeLabel={t('collab.close')}
      onClose={() => {
        if (isAuthRequired) onLeaveRoom();
        onClose();
      }}
    >
      {departureNotice && <p className="collab-hint" role="status" data-testid="collab-departure">{departureNotice}</p>}
      {isAuthRequired ? (
        <form className="collab-form" onSubmit={handleUnlock} data-testid="collab-password-form">
          <p className="collab-hint">{t('collab.passwordPromptHint', { roomId: state.roomId ?? '' })}</p>
          <label className="collab-field">
            <span>{t('collab.passwordLabel')}</span>
            <input
              type="password"
              value={unlockPassword}
              ref={initialInput}
              placeholder={t('collab.passwordPlaceholder')}
              data-testid="collab-unlock-password-input"
              onChange={(event) => setUnlockPassword(event.target.value)}
            />
          </label>
          {displayErrorMessage ? (
            <p className="collab-error" data-testid="collab-error-message">
              {displayErrorMessage}
            </p>
          ) : null}
          <div className="collab-dialog-actions">
            <button type="button" className="primary-button subtle" onClick={() => { onLeaveRoom(); onClose(); }}>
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
      ) : isActiveRoom && state.roomId ? (
        <div className="collab-form" data-testid="collab-connected-summary">
          <p className="collab-hint">
            {state.status === 'reconnecting'
              ? t('collab.statusReconnecting')
              : state.status === 'connecting'
                ? t('collab.connectingHint')
                : t('collab.shareRoomHint')}
          </p>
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
              ref={createTabRef}
              id="collab-tab-create"
              type="button"
              role="tab"
              aria-selected={tab === 'create'}
              aria-controls="collab-tabpanel-create"
              tabIndex={tab === 'create' ? 0 : -1}
              className={tab === 'create' ? 'active' : ''}
              data-testid="collab-tab-create"
              onClick={() => setTab('create')}
              onKeyDown={handleTabKeyDown}
            >
              {t('collab.createTab')}
            </button>
            <button
              ref={joinTabRef}
              id="collab-tab-join"
              type="button"
              role="tab"
              aria-selected={tab === 'join'}
              aria-controls="collab-tabpanel-join"
              tabIndex={tab === 'join' ? 0 : -1}
              className={tab === 'join' ? 'active' : ''}
              data-testid="collab-tab-join"
              onClick={() => setTab('join')}
              onKeyDown={handleTabKeyDown}
            >
              {t('collab.joinTab')}
            </button>
          </div>

          <div className="collab-profile-row">
            <label className="collab-field">
              <span>{t('collab.nicknameLabel')}</span>
              <input
                type="text"
                ref={initialInput}
                value={nickname}
                maxLength={24}
                data-testid="collab-dialog-nickname"
                onChange={(event) => setNickname(event.target.value)}
              />
            </label>
            <span className="collab-field">{t('collab.colorLabel')}</span>
            <div className="collab-color-swatches">
              {COLLAB_PEER_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  className={`collab-color-swatch ${color === swatch ? 'active' : ''}`}
                  style={{ backgroundColor: swatch }}
                  aria-label={swatch}
                  aria-pressed={color === swatch}
                  onClick={() => setColor(swatch)}
                />
              ))}
            </div>
          </div>

          {tab === 'create' ? (
            <form
              id="collab-tabpanel-create"
              role="tabpanel"
              aria-labelledby="collab-tab-create"
              className="collab-form"
              onSubmit={handleCreate}
            >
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

              {displayErrorMessage ? (
                <p className="collab-error" data-testid="collab-error-message">
                  {displayErrorMessage}
                </p>
              ) : null}

              <div className="collab-dialog-actions">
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
            <form
              id="collab-tabpanel-join"
              role="tabpanel"
              aria-labelledby="collab-tab-join"
              className="collab-form"
              onSubmit={handleJoin}
            >
              <label className="collab-field">
                <span>{t('collab.roomIdOrUrlLabel')}</span>
                <input
                  type="text"
                  required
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
              {displayErrorMessage ? (
                <p className="collab-error" data-testid="collab-error-message">
                  {displayErrorMessage}
                </p>
              ) : null}
              <div className="collab-dialog-actions">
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
    </Modal>
  );
}
