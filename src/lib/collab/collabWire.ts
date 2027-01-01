import { reportCollabError } from './collabTelemetry';
import { collabRoomPath, COMPACT_PLACEMENT_PROTOCOL, isPlacementRoomId, PLACEMENT_UPGRADE_MESSAGE, type PlacementProtocol } from './placementRoomProtocol';
import * as Y from 'yjs';
import type { CollabTransportMode } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import { bytesToBase64, generateRoomId } from './collabFrameProtocol';
import { deleteCollabRoomState, saveCollabRoomState } from './indexedDbStore';
import { replaceYDocFromRole } from './roleYjsSchema';

const LOCAL_ROOM_META_PREFIX = 'tw-collab-local-meta:';

const textEncoder = new TextEncoder();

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
  placementProtocol?: PlacementProtocol;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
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
    const roomId = generateRoomId();
    const passwordHash = password ? await sha256Hex(`${roomId}:${password}`) : null;
    // Do not advertise a room that cannot load its initial document.
    if (!(await saveCollabRoomState(roomId, initialState))) throw new Error('Cannot save local room data');
    try {
      localStorage.setItem(`${LOCAL_ROOM_META_PREFIX}${roomId}`, JSON.stringify({ hasPassword: Boolean(passwordHash), passwordHash }));
    } catch (error) {

      reportCollabError('collabWire#1', error);
      await deleteCollabRoomState(roomId);
      throw new Error('Cannot store local room access settings');
    }
    return { roomId, hasPassword: Boolean(passwordHash) };
  }

  const base = getCollabApiBase();
  const response = await fetch(base + '/collab/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      ...(password ? { password } : {}),
      initialStateBase64: bytesToBase64(initialState)
    })
  });
  if (!response.ok) {
    if ([404, 405, 426].includes(response.status)) throw new Error(PLACEMENT_UPGRADE_MESSAGE);
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Failed to create room (${response.status})`);
  }
  const data = (await response.json()) as CreateRemoteRoomResult;
  if (typeof data.roomId !== 'string' || !isPlacementRoomId(data.roomId) || data.placementProtocol !== COMPACT_PLACEMENT_PROTOCOL) {
    throw new Error(PLACEMENT_UPGRADE_MESSAGE);
  }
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
  } catch (error) {

    reportCollabError('collabWire#2', error);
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
  const response = await fetch(base + collabRoomPath(roomId, 'auth'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ password })
  });
  if (response.status === 401) return null;
  if (response.status === 426) throw new Error(PLACEMENT_UPGRADE_MESSAGE);
  if (!response.ok) throw new Error(`Failed to verify room password (${response.status})`);
  const data = (await response.json()) as { authToken?: string };
  return data.authToken ?? null;
}

export type RemoteRoomInfoResult =
  { status: 'ok'; hasPassword: boolean } | { status: 'invalid'; message: string } | { status: 'not-found'; message: string } | { status: 'unreachable' };

const ROOM_INFO_TIMEOUT_MS = 5_000;

export async function fetchRemoteRoomInfo(roomId: string): Promise<RemoteRoomInfoResult> {
  const base = getCollabApiBase();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ROOM_INFO_TIMEOUT_MS);
  try {
    const response = await fetch(base + collabRoomPath(roomId, 'info'), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: abort.signal
    });
    if (isPlacementRoomId(roomId) && [400, 404, 426].includes(response.status)) {
      return { status: 'invalid', message: PLACEMENT_UPGRADE_MESSAGE };
    }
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
  } catch (error) {

    reportCollabError('collabWire#3', error);
    return { status: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}
