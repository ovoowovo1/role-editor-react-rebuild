// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COLLAB_PEER_COLORS } from '../../hooks/useCollabSession';
import { CollabActiveRoomView, CollabCreateRoomForm, CollabProfileFields, CollabUnlockView } from './CollabRoomViews';

afterEach(cleanup);

describe('CollabRoomViews', () => {
  it('renders CollabUnlockView with error and disables submit when password is blank', () => {
    const onLeave = vi.fn();
    const onPasswordChange = vi.fn();
    render(
      <CollabUnlockView
        roomId="room-abc"
        unlockPassword=""
        busy={false}
        errorMessage="Wrong password"
        initialInput={createRef<HTMLInputElement>()}
        onPasswordChange={onPasswordChange}
        onSubmit={vi.fn()}
        onLeave={onLeave}
      />
    );

    expect(screen.getByTestId('collab-error-message')).toHaveTextContent('Wrong password');
    expect(screen.getByTestId('collab-unlock-submit')).toBeDisabled();

    fireEvent.change(screen.getByTestId('collab-unlock-password-input'), { target: { value: 'secret123' } });
    expect(onPasswordChange).toHaveBeenCalledWith('secret123');
  });

  it('renders CollabActiveRoomView share URL and triggers copy/leave actions', () => {
    const onCopyLink = vi.fn();
    const onLeave = vi.fn();
    render(<CollabActiveRoomView roomId="room-xyz" status="connected" transportMode="websocket" onCopyLink={onCopyLink} onLeave={onLeave} />);

    expect((screen.getByTestId('collab-share-url-input') as HTMLInputElement).value).toContain('room-xyz');
    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    expect(onCopyLink).toHaveBeenCalledTimes(1);
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('renders CollabProfileFields and CollabCreateRoomForm', () => {
    const onColorChange = vi.fn();
    render(
      <>
        <CollabProfileFields
          nickname="Alice"
          color={COLLAB_PEER_COLORS[0]}
          initialInput={createRef<HTMLInputElement>()}
          onNicknameChange={vi.fn()}
          onColorChange={onColorChange}
        />
        <CollabCreateRoomForm
          createPassword=""
          transportMode="websocket"
          busy={false}
          errorMessage={null}
          onPasswordChange={vi.fn()}
          onTransportModeChange={vi.fn()}
          onSubmit={vi.fn()}
        />
      </>
    );

    fireEvent.click(screen.getByRole('button', { name: COLLAB_PEER_COLORS[1] }));
    expect(onColorChange).toHaveBeenCalledWith(COLLAB_PEER_COLORS[1]);
  });
});
