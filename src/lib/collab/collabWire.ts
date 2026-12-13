import * as Y from 'yjs';
import type { CollabTransportMode } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import { deleteCollabRoomState, saveCollabRoomState } from './indexedDbStore';
import { replaceYDocFromRole } from './roleYjsSchema';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_CONTROL = 2;

const LOCAL_ROOM_META_PREFIX = 'tw-collab-local-meta:';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type ControlMessage =
  | { type: 'auth'; token?: string; password?: string }
  | { type: 'live-batch-ready' }
  | { type: 'auth-ok'; live?: number; liveBatch?: boolean; hasPassword: boolean }
  | { type: 'auth-required' }
  | { type: 'auth-error'; message: string }
  | { type: 'error'; message: string };

export function encodePrefixedFrame(type: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(payload.length + 1);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function encodeControlFrame(message: ControlMessage): Uint8Array {
  return encodePrefixedFrame(MSG_CONTROL, textEncoder.encode(JSON.stringify(message)));
}

export function decodeControlFrame(payload: Uint8Array): ControlMessage | null {
  try {
    const parsed = JSON.parse(textDecoder.decode(payload)) as Partial<ControlMessage>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return null;
    return parsed as ControlMessage;
  } catch {
    return null;
  }
}

export function encodeTextBytes(text: string): Uint8Array {
  return textEncoder.encode(text);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function generateLocalRoomId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function getCollabApiBase(): string {
  const configured = import.meta.env.VITE_COLLAB_API_BASE || import.meta.env.VITE_COLOR_BLOCK_API_BASE;
  return (configured?.trim() || '/api').replace(/\/+$/, '');
}

export function toWebSocketUrl(httpBase: string, path: string): string {
  const origin = globalThis.location?.origin ?? 'http://localhost:5173';
  const url = new URL(`${httpBase}${path}`, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export interface CreateRemoteRoomResult {
  roomId: string;
  hasPassword: boolean;
  authToken?: string;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createCollabRoomOnServer(
  initialRole: RoleDocument,
  options: { password?: string; transportMode: CollabTransportMode }
): Promise<CreateRemoteRoomResult> {
  const seedDoc = new Y.Doc();
  replaceYDocFromRole(seedDoc, initialRole, 'init');
  const initialState = Y.encodeStateAsUpdate(seedDoc);
  seedDoc.destroy();

  const password = options.password?.trim() || undefined;

  if (options.transportMode === 'local') {
    const roomId = generateLocalRoomId();
    const passwordHash = password ? await sha256Hex(`${roomId}:${password}`) : null;
    // Do not advertise a room that cannot load its initial document.
    if (!(await saveCollabRoomState(roomId, initialState))) throw new Error('Cannot save local room data');
    try {
      localStorage.setItem(
        `${LOCAL_ROOM_META_PREFIX}${roomId}`,
        JSON.stringify({ hasPassword: Boolean(passwordHash), passwordHash })
      );
    } catch {
      await deleteCollabRoomState(roomId);
      throw new Error('Cannot store local room access settings');
    }
    return { roomId, hasPassword: Boolean(passwordHash) };
  }

  const base = getCollabApiBase();
  const response = await fetch(`${base}/collab/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      ...(password ? { password } : {}),
      initialStateBase64: bytesToBase64(initialState)
    })
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Failed to create room (${response.status})`);
  }
  const data = (await response.json()) as { roomId: string; hasPassword: boolean; authToken: string };
  await saveCollabRoomState(data.roomId, initialState);
  return data;
}

export function localAccess(roomId: string): { hasPassword: boolean; passwordHash: string | null } | null {
  try {
    const raw = localStorage.getItem(LOCAL_ROOM_META_PREFIX + roomId);
    if (!raw) return null;
    const meta = JSON.parse(raw);
    if (meta.hasPassword === false && meta.passwordHash === null) return meta;
    if (meta.hasPassword === true && typeof meta.passwordHash === 'string' && meta.passwordHash) return meta;
  } catch {
    // Missing or unreadable metadata must never grant access to a cached document.
  }
  return null;
}

export async function verifyLocalRoomPassword(roomId: string, password: string): Promise<boolean> {
  const meta = localAccess(roomId);
  if (!meta) return false;
  if (!meta.hasPassword) return true;
  return (await sha256Hex(roomId + ':' + password.trim())) === meta.passwordHash;
}

export async function authenticateRemoteRoom(roomId: string, password: string): Promise<string | null> {
  const base = getCollabApiBase();
  const response = await fetch(`${base}/collab/rooms/${encodeURIComponent(roomId)}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ password })
  });
  if (!response.ok) return null;
  const data = (await response.json()) as { authToken?: string };
  return data.authToken ?? null;
}

export type RemoteRoomInfoResult =
  | { status: 'ok'; hasPassword: boolean }
  | { status: 'invalid'; message: string }
  | { status: 'not-found'; message: string }
  | { status: 'unreachable' };

export async function fetchRemoteRoomInfo(roomId: string): Promise<RemoteRoomInfoResult> {
  const base = getCollabApiBase();
  try {
    const response = await fetch(`${base}/collab/rooms/${encodeURIComponent(roomId)}/info`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (response.status === 400) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      return { status: 'invalid', message: body?.error || 'Invalid room ID' };
    }
    if (!response.ok) {
      return { status: 'unreachable' };
    }
    const data = (await response.json()) as { exists?: boolean; hasPassword?: boolean };
    if (!data.exists) {
      return { status: 'not-found', message: 'Room not found' };
    }
    return { status: 'ok', hasPassword: Boolean(data.hasPassword) };
  } catch {
    return { status: 'unreachable' };
  }
}
