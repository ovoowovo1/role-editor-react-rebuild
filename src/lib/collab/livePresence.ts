import * as enc from 'lib0/encoding';
import * as dec from 'lib0/decoding';
import type { CollabCursorPoint, DragPreview } from '../../types/collab';

export const MSG_LIVE = 3;
export interface Motion {
  sequence: number;
  cursor: CollabCursorPoint | null;
  dragPreview: DragPreview | null;
}

// A cursor-only packet also terminates any previous preview. Moves reference
// the immutable origin list in the last start packet for this drag.
export function encodeMotion(client: number, motion: Motion, start: boolean) {
  const e = enc.createEncoder();
  const { cursor, dragPreview: drag } = motion;
  enc.writeUint8(e, MSG_LIVE);
  enc.writeVarUint(e, client);
  enc.writeVarUint(e, motion.sequence);
  enc.writeUint8(e, (cursor ? 1 : 0) | (drag ? start ? 4 : 2 : 0));
  if (cursor) {
    enc.writeFloat64(e, cursor.x);
    enc.writeFloat64(e, cursor.y);
  }
  if (drag) {
    enc.writeVarString(e, drag.dragId);
    enc.writeFloat64(e, drag.dx);
    enc.writeFloat64(e, drag.dy);
    if (start) {
      enc.writeVarUint(e, drag.items.length);
      for (const item of drag.items) {
        enc.writeVarString(e, item.id);
        enc.writeFloat64(e, item.x);
        enc.writeFloat64(e, item.y);
      }
    }
  }
  return enc.toUint8Array(e);
}

export function decodeMotion(payload: Uint8Array, previous: ReadonlyMap<number, Motion>) {
  try {
    const d = dec.createDecoder(payload);
    const client = dec.readVarUint(d);
    const sequence = dec.readVarUint(d);
    const last = previous.get(client);
    if (!Number.isSafeInteger(sequence) || sequence <= (last?.sequence ?? 0)) return;
    const flags = dec.readUint8(d);
    if (flags > 5) return;
    const number = () => {
      const value = dec.readFloat64(d);
      if (!Number.isFinite(value)) throw new Error('Invalid coordinate');
      return value;
    };
    const cursor = flags & 1 ? { x: number(), y: number() } : null;
    let dragPreview: DragPreview | null = null;
    if (flags & 6) {
      const dragId = dec.readVarString(d);
      const dx = number(), dy = number();
      if (flags & 4) {
        const count = dec.readVarUint(d);
        if (!count || count > (payload.length - d.pos) / 17) return;
        const items = [];
        for (let i = 0; i < count; i++) items.push({ id: dec.readVarString(d), x: number(), y: number() });
        dragPreview = { dragId, dx, dy, items };
      } else {
        if (last?.dragPreview?.dragId !== dragId) return;
        dragPreview = { ...last.dragPreview, dx, dy };
      }
    }
    if (dec.hasContent(d)) return;
    return { client, sequence, cursor, dragPreview };
  } catch {
    return;
  }
}
