import { Modal } from '../ui/Modal';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { t, useLocale } from '../../i18n';
import type { CollabPeerProfile, CollabRoomState, CollabTransportMode, CreateRoomOptions, JoinRoomOptions } from '../../types/collab';
import { CollabActiveRoomView, CollabCreateRoomForm, CollabJoinRoomForm, CollabProfileFields, CollabUnlockView } from './CollabRoomViews';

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

const COLLAB_ERROR_KEYS: Record<string, string> = {
  'Invalid room password': 'collab.errorInvalidPassword',
  'Room not found': 'collab.errorRoomNotFound',
  'Invalid room ID': 'collab.errorInvalidRoomId',
  'Local room not found': 'collab.errorLocalRoomNotFound',
  'Cannot restore local room data': 'collab.errorCorruptLocalRoom',
  'Room has no initial document': 'collab.errorNoInitialDocument',
  'Room is full': 'collab.errorRoomFull',
  'Room storage quota exceeded': 'collab.errorStorageQuotaExceeded',
  'Too many failed authentication attempts': 'collab.errorRateLimited',
  'Too many authentication attempts. Please try again later.': 'collab.errorRateLimited',
  'Too many room creation requests. Please try again later.': 'collab.errorRateLimited',
  'Too many failed authentication attempts. Please try again later.': 'collab.errorRateLimited',
  'Rate limit exceeded': 'collab.errorRateLimited',
  'Password must be at least 6 characters': 'collab.errorPasswordTooShort',
  'Password cannot be blank': 'collab.errorPasswordTooShort'
};

function formatCollabError(message: string | null): string | null {
  if (!message) return null;
  const key = COLLAB_ERROR_KEYS[message];
  return key ? t(key) : message;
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
      if (roomId) setCreatePassword('');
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

  const handleLeaveAndClose = () => {
    onLeaveRoom();
    onClose();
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
      {departureNotice && (
        <p className="collab-hint" role="status" data-testid="collab-departure">
          {departureNotice}
        </p>
      )}
      {isAuthRequired ? (
        <CollabUnlockView
          roomId={state.roomId ?? ''}
          unlockPassword={unlockPassword}
          busy={busy}
          errorMessage={displayErrorMessage}
          initialInput={initialInput}
          onPasswordChange={setUnlockPassword}
          onSubmit={handleUnlock}
          onLeave={handleLeaveAndClose}
        />
      ) : isActiveRoom && state.roomId ? (
        <CollabActiveRoomView
          roomId={state.roomId}
          status={state.status}
          transportMode={state.transportMode}
          onCopyLink={onCopyLink}
          onLeave={handleLeaveAndClose}
        />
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

          <CollabProfileFields nickname={nickname} color={color} initialInput={initialInput} onNicknameChange={setNickname} onColorChange={setColor} />

          {tab === 'create' ? (
            <CollabCreateRoomForm
              createPassword={createPassword}
              transportMode={transportMode}
              busy={busy}
              errorMessage={displayErrorMessage}
              onPasswordChange={setCreatePassword}
              onTransportModeChange={setTransportMode}
              onSubmit={handleCreate}
            />
          ) : (
            <CollabJoinRoomForm
              joinInput={joinInput}
              joinPassword={joinPassword}
              busy={busy}
              errorMessage={displayErrorMessage}
              onJoinInputChange={setJoinInput}
              onJoinPasswordChange={setJoinPassword}
              onSubmit={handleJoin}
            />
          )}
        </>
      )}
    </Modal>
  );
}
