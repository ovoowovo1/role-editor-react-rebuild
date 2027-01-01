import { reportCollabError } from './collabTelemetry';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { LIVE_BATCH, MSG_LIVE, QUEUED_LIVE } from './collabFrameProtocol';

export { LIVE_BATCH, QUEUED_LIVE };
export const MAX_QUEUED_MOTION_BYTES = 128;
const MAX_BATCH_BYTES = 16_384;

export function packLiveBatch(frames: readonly Uint8Array[]) {
  const encoder = encoding.createEncoder();
  encoding.writeUint8(encoder, LIVE_BATCH);
  for (const frame of frames) encoding.writeVarUint8Array(encoder, frame);
  return encoding.toUint8Array(encoder);
}

export function unpackLiveBatch(payload: Uint8Array): Uint8Array[] {
  if (payload.length > MAX_BATCH_BYTES) return [];
  try {
    const decoder = decoding.createDecoder(payload);
    const frames: Uint8Array[] = [];
    while (decoding.hasContent(decoder)) {
      const frame = decoding.readVarUint8Array(decoder);
      if (frame[0] !== MSG_LIVE || frame.length > MAX_QUEUED_MOTION_BYTES) return [];
      frames.push(frame);
    }
    return frames;
  } catch (error) {

    reportCollabError('liveBatch#1', error);
    return [];
  }
}

export function isQueueableMotion(frame: Uint8Array): boolean {
  if (frame.length > MAX_QUEUED_MOTION_BYTES) return false;
  try {
    const decoder = decoding.createDecoder(frame.subarray(1));
    decoding.readVarUint(decoder); // client ID
    decoding.readVarUint(decoder); // sequence
    const flags = decoding.readUint8(decoder);
    return flags === 1 || flags === 2 || flags === 3;
  } catch (error) {

    reportCollabError('liveBatch#2', error);
    return false;
  }
}
