export const COMPACT_PLACEMENT_PROTOCOL = 'compact-placement-v1' as const;
export type PlacementProtocol = typeof COMPACT_PLACEMENT_PROTOCOL;
export const PLACEMENT_UPGRADE_MESSAGE = 'This room requires an editor and server that support compact sync (compact-placement-v1).';

export function placementProtocolForRoom(roomId: string): PlacementProtocol | undefined {
  if (/^v3\.[a-zA-Z0-9_-]{12}$/.test(roomId)) return COMPACT_PLACEMENT_PROTOCOL;
}

export function isPlacementRoomId(roomId: string): boolean {
  return placementProtocolForRoom(roomId) !== undefined;
}

export function placementRoomId(nonce: string): string {
  return 'v3.' + nonce;
}

export function supportsPlacementRoom(url: URL, roomId: string): boolean {
  return isPlacementRoomId(roomId) && url.searchParams.get('placement') === COMPACT_PLACEMENT_PROTOCOL;
}

export function collabRoomPath(roomId: string, action: 'info' | 'auth' | 'ws'): string {
  return '/collab/rooms/' + encodeURIComponent(roomId) + '/' + action + '?placement=' + COMPACT_PLACEMENT_PROTOCOL;
}
