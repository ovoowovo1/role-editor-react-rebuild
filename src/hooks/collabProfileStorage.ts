import type { CollabPeerProfile, CollabTransportMode } from '../types/collab';

const PROFILE_STORAGE_KEY = 'tw-role-collab-profile-v1';
export const COLLAB_PEER_COLORS = [
  '#f43f5e',
  '#f97316',
  '#eab308',
  '#22c55e',
  '#06b6d4',
  '#3b82f6',
  '#a855f7',
  '#ec4899'
] as const;

export function randomProfile(): CollabPeerProfile {
  const num = Math.floor(1000 + Math.random() * 9000);
  const color = COLLAB_PEER_COLORS[Math.floor(Math.random() * COLLAB_PEER_COLORS.length)];
  return { name: `Guest-${num}`, color };
}

export function loadStoredProfile(): CollabPeerProfile {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return randomProfile();
    const parsed = JSON.parse(raw) as Partial<CollabPeerProfile>;
    if (typeof parsed.name === 'string' && parsed.name.trim() && typeof parsed.color === 'string') {
      return { name: parsed.name.trim().slice(0, 24), color: parsed.color };
    }
  } catch {
    // Ignore storage errors.
  }
  return randomProfile();
}

export function saveStoredProfile(profile: CollabPeerProfile): void {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Ignore storage errors.
  }
}

export function parseRoomInput(input: string): { roomId: string; transportMode?: CollabTransportMode } {
  const trimmed = input.trim();
  if (!trimmed) return { roomId: '' };
  try {
    if (trimmed.includes('://') || trimmed.includes('?')) {
      const url = new URL(trimmed, window.location.origin);
      const room = url.searchParams.get('room')?.trim() ?? '';
      const transport = url.searchParams.get('transport') === 'local' ? 'local' : undefined;
      if (room) return { roomId: room, transportMode: transport };
    }
  } catch {
    // Treat as raw room ID
  }
  return { roomId: trimmed };
}

export function readInitialRoomParams(): { roomId: string; transportMode: CollabTransportMode } | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const roomId = params.get('room')?.trim();
  if (!roomId) return null;
  const transportMode: CollabTransportMode = params.get('transport') === 'local' ? 'local' : 'websocket';
  return { roomId, transportMode };
}

export function syncRoomQueryUrl(roomId: string | null, transportMode: CollabTransportMode): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (roomId) {
    url.searchParams.set('room', roomId);
    if (transportMode === 'local') url.searchParams.set('transport', 'local');
    else url.searchParams.delete('transport');
  } else {
    url.searchParams.delete('room');
    url.searchParams.delete('transport');
  }
  window.history.replaceState(null, '', url.toString());
}

export function buildCollabShareUrl(roomId: string, transportMode: CollabTransportMode): string {
  const url = new URL(window.location.href);
  url.searchParams.set('room', roomId);
  if (transportMode === 'local') url.searchParams.set('transport', 'local');
  else url.searchParams.delete('transport');
  return url.toString();
}
