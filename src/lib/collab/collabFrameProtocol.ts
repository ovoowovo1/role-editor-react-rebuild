import { reportCollabError } from './collabTelemetry';
import type { PlacementProtocol } from './placementRoomProtocol';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_CONTROL = 2;
export const MSG_LIVE = 3;
export const LIVE_BATCH = 4;
export const QUEUED_LIVE = 5;

export const MIN_ROOM_PASSWORD_LENGTH = 6;
export const MAX_ROOM_PASSWORD_LENGTH = 256;

export type CollabControlMessage =
  | { type: 'auth'; token?: string; password?: string }
  | { type: 'live-batch-ready' }
  | { type: 'compact-transform-ready' }
  | {
      type: 'auth-ok';
      live?: number;
      liveBatch?: boolean;
      compactTransform?: true;
      hasPassword: boolean;
      placementProtocol?: PlacementProtocol;
    }
  | { type: 'auth-required' }
  | { type: 'auth-error'; message: string }
  | { type: 'error'; message: string };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function generateRoomId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function encodePrefixedFrame(type: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(payload.length + 1);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function encodeControlFrame(message: CollabControlMessage): Uint8Array {
  return encodePrefixedFrame(MSG_CONTROL, textEncoder.encode(JSON.stringify(message)));
}

export function decodeControlFrame(payload: Uint8Array): CollabControlMessage | null {
  try {
    const parsed = JSON.parse(textDecoder.decode(payload)) as Partial<CollabControlMessage>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return null;
    return parsed as CollabControlMessage;
  } catch (error) {
    reportCollabError('collabFrameProtocol#1', error);
    return null;
  }
}

export function encodeTextBytes(text: string): Uint8Array {
  return textEncoder.encode(text);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64ToBytes(base64: string): Uint8Array {
  const normalized = base64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
