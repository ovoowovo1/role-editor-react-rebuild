import { bytesToBase64Url, generateRoomId, MAX_ROOM_PASSWORD_LENGTH, MIN_ROOM_PASSWORD_LENGTH } from '../../src/lib/collab/collabFrameProtocol';

export { generateRoomId };

const ROOM_ID_PATTERN = /^[a-zA-Z0-9_-]{6,32}$/;
const PBKDF2_ITERATIONS = 100_000;
const encoder = new TextEncoder();

export type RoomPasswordValidation =
  | { ok: true; value: string | undefined }
  | { ok: false; error: string };

export function validateCreateRoomPassword(raw: unknown): RoomPasswordValidation {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Password must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Password cannot be blank' };
  }
  if (trimmed.length < MIN_ROOM_PASSWORD_LENGTH) {
    return { ok: false, error: `Password must be at least ${MIN_ROOM_PASSWORD_LENGTH} characters` };
  }
  if (trimmed.length > MAX_ROOM_PASSWORD_LENGTH) {
    return { ok: false, error: `Password cannot exceed ${MAX_ROOM_PASSWORD_LENGTH} characters` };
  }
  return { ok: true, value: trimmed };
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_PATTERN.test(roomId);
}

export function generateSecureToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function generateSaltHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) return new Uint8Array(0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBufferView, right: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function hashRoomPassword(password: string, saltHex: string): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), { name: 'PBKDF2' }, false, ['deriveBits']);
  const saltBytes = hexToBytes(saltHex);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes.buffer as ArrayBuffer,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

export async function verifyRoomPassword(password: string, saltHex: string, expectedHashHex: string): Promise<boolean> {
  if (!password || !saltHex || !expectedHashHex) return false;
  const computedHex = await hashRoomPassword(password, saltHex);
  return timingSafeEqualBytes(hexToBytes(computedHex), hexToBytes(expectedHashHex));
}
