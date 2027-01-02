import { ungzip } from 'pako';
import { TWROLE_HEADER } from './roleSerializationLegacy';

function tryParseJson(text: string): unknown | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function tryDecodeBase64(text: string): Uint8Array | null {
  try {
    const binary = atob(text);
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function tryDecodeGzipJson(bytes: Uint8Array): unknown | null {
  try {
    const text = ungzip(bytes, { to: 'string' }) as string;
    const payload = JSON.parse(text) as unknown;
    return payload || null;
  } catch {
    return null;
  }
}

export function decodeRolePayload(bytes: Uint8Array): unknown {
  if (bytes.length > 2 && bytes[0] === TWROLE_HEADER[0] && bytes[1] === TWROLE_HEADER[1]) {
    const payload = tryDecodeGzipJson(bytes.subarray(2));
    if (payload) return payload;
  }

  if (isGzipBytes(bytes)) {
    const payload = tryDecodeGzipJson(bytes);
    if (payload) return payload;
  }

  const text = new TextDecoder().decode(bytes).trim();
  const json = tryParseJson(text);
  if (json) return json;

  if (text) {
    const decoded = tryDecodeBase64(text);
    if (decoded && isGzipBytes(decoded)) {
      const payload = tryDecodeGzipJson(decoded);
      if (payload) return payload;
    }
  }

  throw new Error('Unsupported role file. Expected JSON, .twrole header+gzip, raw gzip JSON, or base64 gzip JSON.');
}
