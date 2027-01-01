import type { FormEvent, RefObject } from 'react';
import { t } from '../../i18n';
import type { CollabRoomState, CollabTransportMode } from '../../types/collab';
import { COLLAB_PEER_COLORS, buildCollabShareUrl } from '../../hooks/useCollabSession';

export function CollabUnlockView({
  roomId,
  unlockPassword,
  busy,
  errorMessage,
  initialInput,
  onPasswordChange,
  onSubmit,
  onLeave
}: {
  roomId: string;
  unlockPassword: string;
  busy: boolean;
  errorMessage: string | null;
  initialInput: RefObject<HTMLInputElement>;
  onPasswordChange(value: string): void;
  onSubmit(event: FormEvent): void;
  onLeave(): void;
}) {
  return (
    <form className="collab-form" onSubmit={onSubmit} data-testid="collab-password-form">
      <p className="collab-hint">{t('collab.passwordPromptHint', { roomId })}</p>
      <label className="collab-field">
        <span>{t('collab.passwordLabel')}</span>
        <input
          type="password"
          value={unlockPassword}
          ref={initialInput}
          placeholder={t('collab.passwordPlaceholder')}
          data-testid="collab-unlock-password-input"
          onChange={(event) => onPasswordChange(event.target.value)}
        />
      </label>
      {errorMessage ? (
        <p className="collab-error" data-testid="collab-error-message">
          {errorMessage}
        </p>
      ) : null}
      <div className="collab-dialog-actions">
        <button type="button" className="primary-button subtle" onClick={onLeave}>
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
  );
}

export function CollabActiveRoomView({
  roomId,
  status,
  transportMode,
  onCopyLink,
  onLeave
}: {
  roomId: string;
  status: CollabRoomState['status'];
  transportMode: CollabTransportMode;
  onCopyLink(): void;
  onLeave(): void;
}) {
  return (
    <div className="collab-form" data-testid="collab-connected-summary">
      <p className="collab-hint">
        {status === 'reconnecting'
          ? t('collab.statusReconnecting')
          : status === 'connecting'
            ? t('collab.connectingHint')
            : t('collab.shareRoomHint')}
      </p>
      <label className="collab-field">
        <span>{t('collab.roomLinkLabel')}</span>
        <input
          type="text"
          readOnly
          value={buildCollabShareUrl(roomId, transportMode)}
          data-testid="collab-share-url-input"
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
      <div className="collab-dialog-actions">
        <button type="button" className="primary-button" onClick={onCopyLink}>
          {t('collab.copyLink')}
        </button>
        <button type="button" className="primary-button subtle" onClick={onLeave}>
          {t('collab.leave')}
        </button>
      </div>
    </div>
  );
}

export function CollabProfileFields({
  nickname,
  color,
  initialInput,
  onNicknameChange,
  onColorChange
}: {
  nickname: string;
  color: string;
  initialInput: RefObject<HTMLInputElement>;
  onNicknameChange(value: string): void;
  onColorChange(value: string): void;
}) {
  return (
    <div className="collab-profile-row">
      <label className="collab-field">
        <span>{t('collab.nicknameLabel')}</span>
        <input
          type="text"
          ref={initialInput}
          value={nickname}
          maxLength={24}
          data-testid="collab-dialog-nickname"
          onChange={(event) => onNicknameChange(event.target.value)}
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
            onClick={() => onColorChange(swatch)}
          />
        ))}
      </div>
    </div>
  );
}

export function CollabCreateRoomForm({
  createPassword,
  transportMode,
  busy,
  errorMessage,
  onPasswordChange,
  onTransportModeChange,
  onSubmit
}: {
  createPassword: string;
  transportMode: CollabTransportMode;
  busy: boolean;
  errorMessage: string | null;
  onPasswordChange(value: string): void;
  onTransportModeChange(mode: CollabTransportMode): void;
  onSubmit(event: FormEvent): void;
}) {
  return (
    <form
      id="collab-tabpanel-create"
      role="tabpanel"
      aria-labelledby="collab-tab-create"
      className="collab-form"
      onSubmit={onSubmit}
    >
      <label className="collab-field">
        <span>{t('collab.optionalPasswordLabel')}</span>
        <input
          type="password"
          value={createPassword}
          placeholder={t('collab.optionalPasswordPlaceholder')}
          data-testid="collab-create-password-input"
          onChange={(event) => onPasswordChange(event.target.value)}
        />
      </label>
      <label className="collab-checkbox">
        <input
          type="checkbox"
          checked={transportMode === 'local'}
          data-testid="collab-local-mode-checkbox"
          onChange={(event) => onTransportModeChange(event.target.checked ? 'local' : 'websocket')}
        />
        <span>{t('collab.localModeLabel')}</span>
      </label>
      {errorMessage ? (
        <p className="collab-error" data-testid="collab-error-message">
          {errorMessage}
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
  );
}

export function CollabJoinRoomForm({
  joinInput,
  joinPassword,
  busy,
  errorMessage,
  onJoinInputChange,
  onJoinPasswordChange,
  onSubmit
}: {
  joinInput: string;
  joinPassword: string;
  busy: boolean;
  errorMessage: string | null;
  onJoinInputChange(value: string): void;
  onJoinPasswordChange(value: string): void;
  onSubmit(event: FormEvent): void;
}) {
  return (
    <form
      id="collab-tabpanel-join"
      role="tabpanel"
      aria-labelledby="collab-tab-join"
      className="collab-form"
      onSubmit={onSubmit}
    >
      <label className="collab-field">
        <span>{t('collab.roomIdOrUrlLabel')}</span>
        <input
          type="text"
          required
          value={joinInput}
          placeholder={t('collab.roomIdOrUrlPlaceholder')}
          data-testid="collab-join-input"
          onChange={(event) => onJoinInputChange(event.target.value)}
        />
      </label>
      <label className="collab-field">
        <span>{t('collab.optionalPasswordLabel')}</span>
        <input
          type="password"
          value={joinPassword}
          placeholder={t('collab.passwordPlaceholder')}
          data-testid="collab-join-password-input"
          onChange={(event) => onJoinPasswordChange(event.target.value)}
        />
      </label>
      {errorMessage ? (
        <p className="collab-error" data-testid="collab-error-message">
          {errorMessage}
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
  );
}
