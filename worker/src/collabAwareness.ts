import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { encodePrefixedFrame, MSG_AWARENESS } from '../../src/lib/collab/collabFrameProtocol';

export const MAX_CLIENT_CLOCKS_PER_SOCKET = 32;
export const MAX_AWARENESS_BYTES = 16 * 1024;

export function encodeAwarenessRemovalFrame(clientClocks: Record<string, number>): Uint8Array | null {
  const validEntries: Array<[number, number]> = [];
  for (const [rawId, clock] of Object.entries(clientClocks)) {
    const clientId = Number(rawId);
    if (!Number.isFinite(clientId) || !Number.isFinite(clock)) continue;
    validEntries.push([clientId, clock]);
  }
  if (!validEntries.length) return null;
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, validEntries.length);
  for (const [clientId, clock] of validEntries) {
    encoding.writeVarUint(enc, clientId);
    encoding.writeVarUint(enc, clock + 1);
    encoding.writeVarString(enc, 'null');
  }
  return encodePrefixedFrame(MSG_AWARENESS, encoding.toUint8Array(enc));
}

export function updateSocketAwarenessClocks(
  payload: Uint8Array,
  currentClocks: Record<string, number>
): { ok: true; nextClocks: Record<string, number>; changed: boolean } | { ok: false } {
  try {
    const decoder = decoding.createDecoder(payload);
    const count = decoding.readVarUint(decoder);
    const nextClocks = { ...currentClocks };
    let clockCount = Object.keys(nextClocks).length;
    let changed = false;
    for (let i = 0; i < count; i += 1) {
      const clientId = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const stateJson = decoding.readVarString(decoder);
      const key = String(clientId);
      if (stateJson === 'null') {
        if (key in nextClocks) {
          delete nextClocks[key];
          clockCount -= 1;
          changed = true;
        }
      } else if (key in nextClocks) {
        if (nextClocks[key] !== clock) {
          nextClocks[key] = clock;
          changed = true;
        }
      } else if (clockCount < MAX_CLIENT_CLOCKS_PER_SOCKET) {
        nextClocks[key] = clock;
        clockCount += 1;
        changed = true;
      }
    }
    return { ok: true, nextClocks, changed };
  } catch {
    return { ok: false };
  }
}
