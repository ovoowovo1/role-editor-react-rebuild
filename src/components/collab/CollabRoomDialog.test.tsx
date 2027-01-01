// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollabRoomState } from '../../types/collab';
import { CollabRoomDialog } from './CollabRoomDialog';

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

describe('CollabRoomDialog', () => {
  afterEach(() => cleanup());

  it('localizes rate-limit and room-full errors in the dialog', () => {
    render(
      <CollabRoomDialog
        open={true}
        departureNotice=""
        state={makeState({ status: 'error', errorMessage: 'Room is full' })}
        onClose={vi.fn()}
        onCreateRoom={vi.fn(async () => null)}
        onJoinRoom={vi.fn(async () => undefined)}
        onSubmitPassword={vi.fn(async () => false)}
        onUpdateProfile={vi.fn()}
        onCopyLink={vi.fn()}
        onLeaveRoom={vi.fn()}
      />
    );

    expect(screen.getByText('此協作房間人數已達上限')).toBeInTheDocument();
  });

  it('renders nothing when closed', () => {
    const { container } = render(
      <CollabRoomDialog
        open={false}
        departureNotice=""
        state={makeState()}
        onClose={vi.fn()}
        onCreateRoom={vi.fn(async () => null)}
        onJoinRoom={vi.fn(async () => undefined)}
        onSubmitPassword={vi.fn(async () => false)}
        onUpdateProfile={vi.fn()}
        onCopyLink={vi.fn()}
        onLeaveRoom={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });
});
