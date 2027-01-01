import { reportCollabError } from './collabTelemetry';
import { isCompactTransformFlags } from './compactTransformProtocol';
import * as enc from 'lib0/encoding';
import * as dec from 'lib0/decoding';
import { MSG_LIVE } from './collabFrameProtocol';
import { decodeCompactTransform } from './compactTransform';
import type { DragPreview } from '../../types/collab';
import type { Motion } from './liveMotionTypes';

export { MSG_LIVE };
export type { Motion };

// A cursor-only packet also terminates any previous preview. Moves reference
// the immutable origin list in the last start packet for this drag.
export function encodeMotion(client: number, motion: Motion, start: boolean) {
  const e = enc.createEncoder();
  const { cursor, dragPreview: drag } = motion;
  enc.writeUint8(e, MSG_LIVE);
  enc.writeVarUint(e, client);
  enc.writeVarUint(e, motion.sequence);
  // A transform is an absolute snapshot. Legacy decoders ignore bit 8.
  const full = start || !!drag?.transform;
  enc.writeUint8(e, (cursor ? 1 : 0) | (drag ? (full ? 4 : 2) : 0) | (drag?.transform ? 8 : 0));
  if (cursor) {
    enc.writeFloat64(e, cursor.x);
    enc.writeFloat64(e, cursor.y);
  }
  if (drag) {
    enc.writeVarString(e, drag.dragId);
    enc.writeFloat64(e, drag.dx);
    enc.writeFloat64(e, drag.dy);
    if (full) {
      enc.writeVarUint(e, drag.items.length);
      for (const item of drag.items) {
        enc.writeVarString(e, item.id);
        enc.writeFloat64(e, item.x);
        enc.writeFloat64(e, item.y);
        if (drag.transform) {
          enc.writeFloat64(e, item.rotation ?? 0);
          enc.writeFloat64(e, item.scaleX ?? 1);
          enc.writeFloat64(e, item.scaleY ?? 1);
        }
      }
    }
  }
  return enc.toUint8Array(e);
}

export function decodeMotion(payload: Uint8Array, previous: ReadonlyMap<number, Motion>, supportsCompact = false) {
  try {
    const d = dec.createDecoder(payload);
    const client = dec.readVarUint(d);
    const sequence = dec.readVarUint(d);
    const last = previous.get(client);
    if (!Number.isSafeInteger(sequence) || sequence <= (last?.sequence ?? 0)) return;
    const flags = dec.readUint8(d);
    if (isCompactTransformFlags(flags)) {
      if (!supportsCompact || sequence < 1) return;
      const decoded = decodeCompactTransform(d, flags);
      return decoded ? { client, sequence, ...decoded } : undefined;
    }
    if (flags > 5 && flags !== 12 && flags !== 13) return;
    const transform = (flags & 8) !== 0;
    const number = () => {
      const value = dec.readFloat64(d);
      if (!Number.isFinite(value)) throw new Error('Invalid coordinate');
      return value;
    };
    const cursor = flags & 1 ? { x: number(), y: number() } : null;
    let dragPreview: DragPreview | null = null;
    if (flags & 6) {
      const dragId = dec.readVarString(d);
      const dx = number(),
        dy = number();
      if (flags & 4) {
        const count = dec.readVarUint(d);
        if (!count || count > (payload.length - d.pos) / (transform ? 41 : 17)) return;
        const items = [];
        for (let i = 0; i < count; i++) {
          const point = { id: dec.readVarString(d), x: number(), y: number() };
          items.push(transform ? { ...point, rotation: number(), scaleX: number(), scaleY: number() } : point);
        }
        dragPreview = transform ? { dragId, dx, dy, items, transform: true } : { dragId, dx, dy, items };
      } else {
        if (last?.dragPreview?.dragId !== dragId || last.dragPreview.transform) return;
        dragPreview = { ...last.dragPreview, dx, dy };
      }
    }
    if (dec.hasContent(d)) return;
    return { client, sequence, cursor, dragPreview };
  } catch (error) {

    reportCollabError('livePresence#1', error);
    return;
  }
}
