import type { DecorationTransformTarget } from '../lib/editor/editorHistoryTypes';
import type { RoleDocument } from './role';

export type CollabConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth-required'
  | 'error';

export type CollabTransportMode = 'websocket' | 'local';

export interface CollabPeerProfile {
  name: string;
  color: string;
}

export interface CollabCursorPoint {
  x: number;
  y: number;
}

export interface DragPreview {
  dragId: string;
  items: readonly { id: string; x: number; y: number; rotation?: number; scaleX?: number; scaleY?: number }[];
  transform?: true;
  dx: number;
  dy: number;
}

export interface RemotePeerPresence {
  clientId: number;
  name: string;
  color: string;
  selectedIds: string[];
  cursor: CollabCursorPoint | null;
  dragPreview?: DragPreview | null;
  dragOrder?: number;
}

export interface PeerMotionSource {
  current: RemotePeerPresence[];
  localTransformIds?: ReadonlySet<string>;
  draw?: (dragging: boolean) => void;
}

export interface CollabRoomState {
  status: CollabConnectionStatus;
  roomId: string | null;
  transportMode: CollabTransportMode;
  hasPassword: boolean;
  errorMessage: string | null;
  profile: CollabPeerProfile;
}

export interface RoleCollabBridge {
  isActive(): boolean;
  commitDiff(before: RoleDocument, after: RoleDocument): boolean;
  previewTransform?(before: DecorationTransformTarget[], after: DecorationTransformTarget[]): void;
  finishTransformPreview?(commit: boolean): boolean | undefined;
  committedTransformRole?(): RoleDocument | undefined;
  replaceDocument(role: RoleDocument): void;
  undo(): boolean;
  redo(): boolean;
}

export interface CreateRoomOptions {
  password?: string;
  transportMode?: CollabTransportMode;
}

export interface JoinRoomOptions {
  roomId: string;
  password?: string;
  transportMode?: CollabTransportMode;
}
