import { describe, expect, it } from 'vitest';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { RemotePeerPresence } from '../../types/collab';
import { CollabPresenceController } from './collabPresenceController';
import { encodeCompact } from './compactTransform';
import { encodeMotion } from './livePresence';

function withPresence(run: (state: ReturnType<typeof fixture>) => void) {
  const setup = fixture();
  try {
    run(setup);
  } finally {
    setup.controller.destroy();
    setup.sender.destroy();
    setup.doc.destroy();
    setup.remoteDoc.destroy();
  }
}

function fixture() {
  const doc = new Y.Doc();
  const remoteDoc = new Y.Doc();
  doc.clientID = 101;
  remoteDoc.clientID = 202;
  const frames: Uint8Array[] = [];
  const updates: RemotePeerPresence[][] = [];
  const motions: boolean[] = [];
  const controller = new CollabPresenceController(doc, 'websocket', { name: 'Local', color: '#123456' }, 'remote', {
    isAuthed: () => true,
    isDestroyed: () => false,
    bufferedAmount: () => 0,
    send: frame => frames.push(frame.slice()),
    onPeersChange: peers => updates.push(peers),
    onMotion: (_peers, dragging) => motions.push(dragging)
  });
  const sender = new Awareness(remoteDoc);
  function receive(state: Record<string, unknown> | null) {
    sender.setLocalState(state);
    controller.applyRemoteAwarenessUpdate(encodeAwarenessUpdate(sender, [remoteDoc.clientID]));
    return updates.at(-1) ?? [];
  }
  return { controller, sender, doc, remoteDoc, receive, frames, motions };
}

describe('remote selection identity', () => {
  it('preserves ordered duplicates during cursor and profile updates, and refreshes reordered selection', () => {
    withPresence(({ receive }) => {
      const [first] = receive({ name: 'Peer', selectedIds: ['a', 9, 'b', 'a'], cursor: { x: 1, y: 2 } });
      const [moved] = receive({
        name: 'Renamed',
        color: '#123abc',
        selectedIds: ['a', null, 'b', 'a'],
        cursor: { x: 4, y: 5 }
      });
      expect(moved).toMatchObject({
        name: 'Renamed',
        color: '#123abc',
        selectedIds: ['a', 'b', 'a'],
        cursor: { x: 4, y: 5 }
      });
      expect(moved.selectedIds).toBe(first.selectedIds);
      const [reordered] = receive({ name: 'Renamed', selectedIds: ['b', 'a', 'a'] });
      expect(reordered.selectedIds).not.toBe(first.selectedIds);
      expect(reordered.selectedIds).toEqual(['b', 'a', 'a']);
      expect(first.selectedIds).toEqual(['a', 'b', 'a']);
    });
  });

  it('clears malformed and missing selections; removes and restores a returning peer', () => {
    withPresence(({ receive }) => {
      expect(receive({ name: 'Peer', selectedIds: ['a'] })[0].selectedIds).toEqual(['a']);
      const [cleared] = receive({ name: 'Peer', selectedIds: { 0: 'a', length: 1 } });
      expect(cleared.selectedIds).toEqual([]);
      const [absent] = receive({ name: 'Peer' });
      expect(absent.selectedIds).toBe(cleared.selectedIds);
      expect(receive(null)).toEqual([]);
      const [returning] = receive({ name: 'Peer', selectedIds: ['a'] });
      expect(returning.selectedIds).toEqual(['a']);
      expect(returning.selectedIds).not.toBe(absent.selectedIds);
    });
  });
});

it('refreshes only the changed peer and preserves the others across removal and return', () => {
  withPresence(({ controller, receive }) => {
    const thirdDoc = new Y.Doc();
    thirdDoc.clientID = 303;
    const sender = new Awareness(thirdDoc);
    const receiveThird = (state: Record<string, unknown> | null) => {
      sender.setLocalState(state);
      controller.applyRemoteAwarenessUpdate(encodeAwarenessUpdate(sender, [thirdDoc.clientID]));
    };
    try {
      receive({ name: 'First', selectedIds: ['a'], cursor: { x: 1, y: 2 } });
      receiveThird({ name: 'Third', selectedIds: ['b', 8, 'b'], cursor: { x: 4, y: 5 } });
      const [first, third] = controller.getPeers();
      expect(third.selectedIds).toEqual(['b', 'b']);
      const [moved, stationary] = receive({ name: 'First', selectedIds: ['a'], cursor: { x: 9, y: 8 } });
      expect(moved).not.toBe(first);
      expect(moved.cursor).toEqual({ x: 9, y: 8 });
      expect(moved.selectedIds).toBe(first.selectedIds);
      expect(stationary).toBe(third);

      receiveThird(null);
      expect(controller.getPeers()).toEqual([moved]);
      expect(controller.getPeers()[0]).toBe(moved);
      receiveThird({ name: 'Returned', selectedIds: ['c'] });
      const [stillMoved, returned] = controller.getPeers();
      expect(stillMoved).toBe(moved);
      expect(returned).toMatchObject({ clientId: 303, name: 'Returned', selectedIds: ['c'] });
      expect(returned).not.toBe(third);
    } finally {
      sender.destroy();
      thirdDoc.destroy();
    }
  });
});

it('accepts the same stationary awareness clock after reconnect, but rejects departed peers and stale in-session frames', () => {
  withPresence(({ controller, sender, remoteDoc, receive }) => {
    controller.applyAuthCapabilities(true, true);
    receive({ name: 'Still online', live: 1, selectedIds: ['a'] });
    const first = encodeAwarenessUpdate(sender, [remoteDoc.clientID]);
    const departedDoc = new Y.Doc();
    departedDoc.clientID = 303;
    const departed = new Awareness(departedDoc);
    try {
      departed.setLocalState({ name: 'Left', live: 1 });
      const departedFrame = encodeAwarenessUpdate(departed, [departedDoc.clientID]);
      controller.applyRemoteAwarenessUpdate(departedFrame);
      departed.setLocalState(null);
      controller.applyRemoteAwarenessUpdate(encodeAwarenessUpdate(departed, [departedDoc.clientID]));
      for (let i = 0; i < 4; i++) {
        controller.resetPresence();
        expect(controller.getPeers()).toEqual([]);
        controller.applyAuthCapabilities(true, true);
        controller.applyRemoteAwarenessUpdate(departedFrame);
        expect(controller.getPeers()).toEqual([]);
        controller.applyRemoteAwarenessUpdate(first);
        expect(controller.getPeers()).toMatchObject([{ name: 'Still online', selectedIds: ['a'] }]);
      }
      receive({ name: 'Updated', live: 1, selectedIds: ['b'] });
      controller.applyRemoteAwarenessUpdate(first);
      expect(controller.getPeers()).toMatchObject([{ name: 'Updated', selectedIds: ['b'] }]);
    } finally {
      departed.destroy();
      departedDoc.destroy();
    }
  });
});

it.each([false, true])('retains absolute preview ownership on cursor-only packets (compact: %s)', compact => {
  withPresence(({ controller, remoteDoc, receive, motions }) => {
    controller.applyAuthCapabilities(true, true, compact);
    receive({ name: 'Peer', live: 1 });
    const items = Array.from({ length: 64 }, (_, i) => ({
      id: 'shared-layer-' + i,
      x: i,
      y: 2,
      rotation: 30,
      scaleX: 2,
      scaleY: 3
    }));
    const snapshot = {
      dragId: 'held-transform',
      dx: 0,
      dy: 0,
      transform: true as const,
      items
    };
    const send = (sequence: number, dragPreview: typeof snapshot | null, cursorX: number) => {
      const motion = { sequence, cursor: { x: cursorX, y: 0 }, dragPreview };
      const wire = compact && dragPreview ? encodeCompact(remoteDoc.clientID, motion) : encodeMotion(remoteDoc.clientID, motion, true);
      expect(wire).not.toBeNull();
      controller.handleIncomingLiveMotion(wire!.subarray(1));
      return controller.getPeers()[0];
    };
    const first = send(1, snapshot, 1);
    const cursorOnly = send(2, snapshot, 2);
    expect(cursorOnly.cursor).toEqual({ x: 2, y: 0 });
    expect(cursorOnly.dragOrder).toBe(first.dragOrder);
    expect(cursorOnly.dragPreview).toBe(first.dragPreview);
    expect(motions.at(-1)).toBe(false);
    let sequence = 2;
    for (const field of ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const) {
      const next = {
        ...snapshot,
        items: items.map((item, i) => (i === 63 ? { ...item, [field]: item[field] + 1 } : item))
      };
      const prior = send(++sequence, next, 3);
      expect(prior.dragOrder).toBeGreaterThan(first.dragOrder!);
      expect(prior.dragPreview?.items[63][field]).toBe(items[63][field] + 1);
      expect(motions.at(-1)).toBe(true);
      const identical = send(++sequence, next, 4);
      expect(identical.dragOrder).toBe(prior.dragOrder);
      expect(identical.dragPreview).toBe(prior.dragPreview);
      expect(motions.at(-1)).toBe(false);
    }
    const ending = send(20, null, 5);
    expect(ending.dragPreview).toBeNull();
    expect(ending.dragOrder).toBeUndefined();
  });
});

it('reuses identical full translation origins but accepts a corrected keyframe', () => {
  withPresence(({ controller, remoteDoc, receive, motions }) => {
    controller.applyAuthCapabilities(true, true);
    receive({ name: 'Peer', live: 1 });
    const first = {
      dragId: 'move',
      dx: 5,
      dy: 2,
      items: [{ id: 'a', x: 0, y: 1 }]
    };
    const send = (sequence: number, dragPreview: typeof first, start: boolean) => {
      controller.handleIncomingLiveMotion(encodeMotion(remoteDoc.clientID, { sequence, cursor: { x: sequence, y: 0 }, dragPreview }, start).subarray(1));
      return controller.getPeers()[0];
    };
    const old = send(1, first, true);
    const keyframe = send(2, first, true);
    expect(keyframe.dragPreview).toBe(old.dragPreview);
    expect(keyframe.dragOrder).toBe(old.dragOrder);
    const delta = send(3, first, false);
    expect(delta.dragPreview).toBe(old.dragPreview);
    expect(motions.at(-1)).toBe(false);
    const corrected = send(4, { ...first, items: [{ id: 'a', x: 7, y: 1 }] }, true);
    expect(corrected.dragOrder).toBeGreaterThan(old.dragOrder!);
    expect(corrected.dragPreview?.items[0].x).toBe(7);
    expect(motions.at(-1)).toBe(true);
    const moved = send(5, { ...first, dx: 6 }, false);
    expect(moved.dragPreview?.items).toBe(corrected.dragPreview?.items);
    expect(moved.dragPreview?.dx).toBe(6);
  });
});
