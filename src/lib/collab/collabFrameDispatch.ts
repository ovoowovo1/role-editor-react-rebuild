import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import type * as Y from 'yjs';
import type { CollabConnectionStatus } from '../../types/collab';
import {
  decodeControlFrame,
  encodePrefixedFrame,
  LIVE_BATCH,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_LIVE,
  MSG_SYNC,
  type CollabControlMessage
} from './collabFrameProtocol';
import { unpackLiveBatch } from './liveBatch';
import type { CollabPresenceController } from './collabPresenceController';
import { isYDocInitialized } from './roleYjsSchema';

export interface CollabFrameDispatchContext {
  readonly doc: Y.Doc;
  readonly remoteOrigin: string;
  readonly presence: CollabPresenceController;
  isAuthed(): boolean;
  isSynced(): boolean;
  hasPassword(): boolean;
  markSynced(): void;
  send(frame: Uint8Array): void;
  onControlFrame(control: CollabControlMessage): void;
  onStatusChange(status: CollabConnectionStatus, errorMessage?: string | null, hasPassword?: boolean): void;
}

export function dispatchCollabIncomingFrame(
  ctx: CollabFrameDispatchContext,
  bytes: Uint8Array
): void {
  if (bytes.length < 1) return;
  const frameType = bytes[0];
  const payload = bytes.subarray(1);

  if (frameType === MSG_CONTROL) {
    const control = decodeControlFrame(payload);
    if (control) ctx.onControlFrame(control);
    return;
  }

  if (!ctx.isAuthed()) return;

  if (frameType === MSG_SYNC) {
    const decoder = decoding.createDecoder(payload);
    const replyEncoder = encoding.createEncoder();
    const message = syncProtocol.readSyncMessage(decoder, replyEncoder, ctx.doc, ctx.remoteOrigin, (error) => {
      throw error;
    });
    if (encoding.length(replyEncoder) > 0) {
      ctx.send(encodePrefixedFrame(MSG_SYNC, encoding.toUint8Array(replyEncoder)));
    }
    if (!ctx.isSynced() && message === syncProtocol.messageYjsSyncStep2) {
      if (!isYDocInitialized(ctx.doc)) {
        ctx.onStatusChange('error', 'Room has no initial document', ctx.hasPassword());
        return;
      }
      ctx.markSynced();
      ctx.onStatusChange('connected', null, ctx.hasPassword());
    }
    return;
  }

  if (frameType === LIVE_BATCH && ctx.presence.supportsLiveBatch) {
    const frames = unpackLiveBatch(payload);
    if (!frames.length) return;
    ctx.presence.beginLiveBatch(() => {
      for (const frame of frames) dispatchCollabIncomingFrame(ctx, frame);
    });
    return;
  }

  if (frameType === MSG_LIVE) {
    ctx.presence.handleIncomingLiveMotion(payload);
    return;
  }

  if (frameType === MSG_AWARENESS) {
    ctx.presence.applyRemoteAwarenessUpdate(payload);
  }
}
