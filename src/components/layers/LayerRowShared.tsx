import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent
} from 'react';
import { t } from '../../i18n';
import type { RemotePeerPresence } from '../../types/collab';

export type RowDragPointerDown = (rowId: string, event: ReactPointerEvent<HTMLButtonElement>) => void;
export type RowDragKeyDown = (rowId: string, event: ReactKeyboardEvent<HTMLButtonElement>) => void;

function peerInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : '?';
}

export function resolveLockTitle(isLocked: boolean, isInheritedLock: boolean): string {
  if (isInheritedLock) return t('layer.lockedByGroup');
  return isLocked ? t('layer.unlock') : t('layer.lock');
}

export function LayerDragHandle({
  className,
  testId,
  rowId,
  disabled,
  isDragging,
  title,
  onDragPointerDown,
  onDragKeyDown
}: {
  className: string;
  testId: string;
  rowId: string;
  disabled: boolean;
  isDragging: boolean;
  title: string;
  onDragPointerDown?: RowDragPointerDown;
  onDragKeyDown?: RowDragKeyDown;
}) {
  return (
    <button
      className={className}
      type="button"
      data-testid={testId}
      aria-pressed={!disabled && isDragging}
      disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      aria-label={title}
      title={title}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={disabled ? undefined : (event) => onDragPointerDown?.(rowId, event)}
      onKeyDown={disabled ? undefined : (event) => onDragKeyDown?.(rowId, event)}
    >
      <span aria-hidden="true">⋮⋮</span>
    </button>
  );
}

export function LayerPeerBadges({
  remotePeers,
  testId
}: {
  remotePeers?: readonly RemotePeerPresence[];
  testId: string;
}) {
  if (!remotePeers?.length) return null;
  return (
    <div className="layer-peer-badges" data-testid={testId}>
      {remotePeers.slice(0, 3).map((peer) => (
        <span
          key={peer.clientId}
          className="layer-peer-dot"
          style={{ backgroundColor: peer.color }}
          title={peer.name}
        >
          {peerInitial(peer.name)}
        </span>
      ))}
    </div>
  );
}
