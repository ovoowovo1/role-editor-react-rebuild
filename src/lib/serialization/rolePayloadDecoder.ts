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
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function decodeRolePayload(bytes: Uint8Array): unknown {
  if (bytes.length > 2 && bytes[0] === TWROLE_HEADER[0] && bytes[1] === TWROLE_HEADER[1]) {
    try {
      const text = ungzip(bytes.subarray(2), { to: 'string' }) as string;
      const payload = JSON.parse(text) as unknown;
      if (payload) return payload;
    } catch {
      // Fall through to report a normalized Error instead of raw pako string.
    }
  }

  if (isGzipBytes(bytes)) {
    try {
      const text = ungzip(bytes, { to: 'string' }) as string;
      const payload = JSON.parse(text) as unknown;
      if (payload) return payload;
    } catch {
      // Fall through to text/base64 attempts.
    }
  }

  const text = new TextDecoder().decode(bytes).trim();
  const json = tryParseJson(text);
  if (json) return json;

  if (text) {
    const decoded = tryDecodeBase64(text);
    if (decoded && isGzipBytes(decoded)) {
      try {
        const jsonText = ungzip(decoded, { to: 'string' }) as string;
        const payload = JSON.parse(jsonText) as unknown;
        if (payload) return payload;
      } catch {
        // Fall through to the stable unsupported-format error below.
      }
    }
  }

  throw new Error('Unsupported role file. Expected JSON, .twrole header+gzip, raw gzip JSON, or base64 gzip JSON.');
}
