import { memo, useEffect, useRef, useState } from 'react';
import { t, useLocale } from '../../i18n';
import type { CollabPeerProfile, CollabRoomState, RemotePeerPresence } from '../../types/collab';
import { COLLAB_PEER_COLORS } from '../../hooks/useCollabSession';

interface CollabToolbarProps {
  state: CollabRoomState;
  remotePeers: readonly RemotePeerPresence[];
  onOpenDialog(): void;
  onCopyLink(): void;
  onRecovery(): void;
  onLeaveRoom(): void;
  onUpdateProfile(profile: Partial<CollabPeerProfile>): void;
}

function peerInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  return Array.from(trimmed).slice(0, 2).join('').toUpperCase();
}

export const CollabToolbar = memo(function CollabToolbar({
  state,
  remotePeers,
  onOpenDialog,
  onCopyLink,
  onRecovery,
  onLeaveRoom,
  onUpdateProfile
}: CollabToolbarProps) {
  useLocale();
  const [editingProfile, setEditingProfile] = useState(false);
  const [draftName, setDraftName] = useState(state.profile.name);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const avatarButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (state.status === 'disconnected' && !state.roomId) {
      setEditingProfile(false);
    }
  }, [state.roomId, state.status]);

  useEffect(() => {
    if (!editingProfile) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (popoverRef.current?.contains(target) || avatarButtonRef.current?.contains(target))
      ) {
        return;
      }
      setEditingProfile(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setEditingProfile(false);
        avatarButtonRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [editingProfile]);

  if (state.status === 'disconnected' && !state.roomId) {
    return (
      <div className="collab-toolbar">
        <button
          type="button"
          className="primary-button subtle collab-trigger"
          data-testid="collab-open-button"
          onClick={onOpenDialog}
        >
          {t('collab.openRoom')}
        </button>
      </div>
    );
  }

  const statusLabel =
    state.status === 'connected'
      ? t('collab.connected')
      : state.status === 'reconnecting'
        ? t('collab.reconnecting')
        : state.status === 'auth-required'
          ? t('collab.passwordRequired')
          : state.status === 'error'
            ? t('collab.error')
            : t('collab.connecting');

  const remoteCursorCount = remotePeers.filter((peer) => peer.cursor !== null).length;

  return (
    <div
      className="collab-toolbar collab-active"
      data-testid="collab-toolbar"
      data-remote-cursor-count={String(remoteCursorCount)}
    >
      <button
        type="button"
        className={`collab-status-chip collab-status-${state.status}`}
        data-testid="collab-status-chip"
        title={state.roomId ? `${statusLabel} (${state.roomId})` : statusLabel}
        onClick={onOpenDialog}
      >
        <span className="collab-status-dot" aria-hidden="true" />
        <span>{statusLabel}</span>
        {state.hasPassword ? <span aria-hidden="true">🔒</span> : null}
      </button>

      <div className="collab-peers" data-testid="collab-peer-list" aria-label={t('collab.onlinePeers')}>
        <button
          ref={avatarButtonRef}
          type="button"
          className="collab-peer-avatar collab-peer-self"
          style={{ backgroundColor: state.profile.color }}
          title={t('collab.editProfileTitle', { name: state.profile.name })}
          aria-expanded={editingProfile}
          data-testid="collab-self-avatar"
          onClick={() => {
            setDraftName(state.profile.name);
            setEditingProfile((prev) => !prev);
          }}
        >
          {peerInitials(state.profile.name)}
        </button>

        {remotePeers.slice(0, 5).map((peer) => (
          <span
            key={peer.clientId}
            className="collab-peer-avatar"
            style={{ backgroundColor: peer.color }}
            title={peer.name}
            data-testid={`collab-remote-peer-${peer.clientId}`}
          >
            {peerInitials(peer.name)}
          </span>
        ))}
        {remotePeers.length > 5 ? (
          <span className="collab-peer-more">+{remotePeers.length - 5}</span>
        ) : null}
      </div>

      {editingProfile ? (
        <div ref={popoverRef} className="collab-profile-popover" data-testid="collab-profile-popover">
          <input
            type="text"
            value={draftName}
            maxLength={24}
            placeholder={t('collab.nicknamePlaceholder')}
            data-testid="collab-nickname-input"
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                event.nativeEvent.stopPropagation();
                setEditingProfile(false);
                avatarButtonRef.current?.focus();
                return;
              }
              if (event.key === 'Enter') {
                onUpdateProfile({ name: draftName });
                setEditingProfile(false);
              }
            }}
          />
          <div className="collab-color-swatches">
            {COLLAB_PEER_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                className={`collab-color-swatch ${state.profile.color === color ? 'active' : ''}`}
                style={{ backgroundColor: color }}
                aria-label={color}
                aria-pressed={state.profile.color === color}
                onClick={() => onUpdateProfile({ color })}
              />
            ))}
          </div>
          <button
            type="button"
            className="primary-button"
            onClick={() => {
              onUpdateProfile({ name: draftName });
              setEditingProfile(false);
            }}
          >
            {t('insert.save')}
          </button>
        </div>
      ) : null}

      <button type="button" className="primary-button subtle" data-testid="collab-recovery"
        disabled={state.status !== 'connected'} onClick={onRecovery} title={t('collab.recovery')}
        aria-label={t('collab.recovery')}>↺</button>
      <button
        type="button"
        className="primary-button subtle"
        data-testid="collab-copy-link"
        onClick={onCopyLink}
      >
        {t('collab.copyLink')}
      </button>
      <button
        type="button"
        className="primary-button subtle"
        data-testid="collab-leave-button"
        onClick={() => {
          setEditingProfile(false);
          onLeaveRoom();
        }}
      >
        {t('collab.leave')}
      </button>
    </div>
  );
});
