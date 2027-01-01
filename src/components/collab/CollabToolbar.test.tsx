// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollabRoomState } from '../../types/collab';
import { CollabToolbar } from './CollabToolbar';

function makeState(overrides: Partial<CollabRoomState> = {}): CollabRoomState {
  return {
    status: 'disconnected',
    roomId: null,
    transportMode: 'websocket',
    hasPassword: false,
    errorMessage: null,
    profile: { name: 'Alice', color: '#38bdf8' },
    ...overrides
  };
}

describe('CollabToolbar', () => {
  afterEach(() => cleanup());

  it('shows open-room button when disconnected and invokes onOpenDialog', () => {
    const onOpenDialog = vi.fn();
    render(
      <CollabToolbar
        state={makeState()}
        remotePeers={[]}
        onOpenDialog={onOpenDialog}
        onCopyLink={vi.fn()}
        onRecovery={vi.fn()}
        onLeaveRoom={vi.fn()}
        onUpdateProfile={vi.fn()}
      />
    );

    const btn = screen.getByRole('button');
    fireEvent.click(btn);
    expect(onOpenDialog).toHaveBeenCalledTimes(1);
  });

  it('shows connected controls and remote peer initials when connected', () => {
    const onCopyLink = vi.fn();
    const onLeaveRoom = vi.fn();
    render(
      <CollabToolbar
        state={makeState({ status: 'connected', roomId: 'p1.ABCDEF123456' })}
        remotePeers={[{ clientId: 2, name: 'Bob', color: '#f97316', selectedIds: [], cursor: null, dragPreview: null }]}
        onOpenDialog={vi.fn()}
        onCopyLink={onCopyLink}
        onRecovery={vi.fn()}
        onLeaveRoom={onLeaveRoom}
        onUpdateProfile={vi.fn()}
      />
    );

    expect(screen.getByText('AL')).toBeInTheDocument();
    expect(screen.getByText('BO')).toBeInTheDocument();
  });
});
