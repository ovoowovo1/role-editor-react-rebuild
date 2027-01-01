// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemotePeerPresence } from '../../types/collab';
import { LayerDragHandle, LayerPeerBadges, resolveLockTitle } from './LayerRowShared';

afterEach(cleanup);

describe('LayerRowShared', () => {
  it('renders LayerDragHandle and forwards pointer/keyboard events when enabled', () => {
    const onDragPointerDown = vi.fn();
    const onDragKeyDown = vi.fn();

    render(
      <LayerDragHandle
        className="drag-handle"
        testId="drag-1"
        rowId="r1"
        disabled={false}
        isDragging={false}
        title="Drag"
        onDragPointerDown={onDragPointerDown}
        onDragKeyDown={onDragKeyDown}
      />
    );

    const handle = screen.getByTestId('drag-1');
    fireEvent.pointerDown(handle);
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(onDragPointerDown).toHaveBeenCalledTimes(1);
    expect(onDragKeyDown).toHaveBeenCalledTimes(1);
  });

  it('renders up to 3 peer initials in LayerPeerBadges and resolves lock titles', () => {
    const peers: RemotePeerPresence[] = [
      { clientId: 1, name: 'Alice', color: '#f00', selectedIds: [], cursor: null },
      { clientId: 2, name: 'Bob', color: '#0f0', selectedIds: [], cursor: null },
      { clientId: 3, name: 'Cara', color: '#00f', selectedIds: [], cursor: null },
      { clientId: 4, name: 'Dan', color: '#ff0', selectedIds: [], cursor: null }
    ];
    render(<LayerPeerBadges remotePeers={peers} testId="peers" />);
    const container = screen.getByTestId('peers');
    expect(container.querySelectorAll('.layer-peer-dot')).toHaveLength(3);
    expect(container).toHaveTextContent('ABC');
    expect(resolveLockTitle(true, true)).toBeTruthy();
    expect(resolveLockTitle(false, false)).toBeTruthy();
  });
});
