import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import { encodeMotion, decodeMotion, type Motion } from './livePresence';
import { describe, expect, it, vi } from 'vitest';
import { CollabSessionEngine } from './collabSession';
import { syncRemoteDrags } from '../../components/character-stage/remoteDrag';
import type { StageSceneState, DragState } from '../../components/character-stage/types';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';

const preview = { dragId: '1', items: [{ id: 'a', x: 2, y: 3 }], dx: 4, dy: 5 };
const profile = { name: 'Alice', color: '#ff0000' };

describe('collaboration drag previews', () => {
  it('coalesces moves over 33ms and clears pending awareness without a document transaction', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
    const engine = new CollabSessionEngine({
      roomId: 'drag-test', transportMode: 'local', profile,
      callbacks: { onStatusChange: vi.fn(), onPeersChange: vi.fn(), onRemoteRoleChange: vi.fn() }
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const change = vi.fn();
      engine.doc.on('update', change);
      const motions = new Map<number, Motion>();
      const send = vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(frame => {
        if (frame[0] !== 3) return;
        const next = decodeMotion(frame.subarray(1), motions)!;
        motions.set(next.client, next);
      });
      const read = () => motions.get(engine.doc.clientID)?.dragPreview;
      engine.setLocalDragPreview(preview);
      expect(read()).toEqual(preview);
      engine.setLocalDragPreview({ ...preview, dx: 10 });
      engine.setLocalDragPreview({ ...preview, dx: 11 });
      vi.advanceTimersByTime(32);
      expect(read()?.dx).toBe(4);
      vi.advanceTimersByTime(1);
      expect(read()?.dx).toBe(11);
      engine.setLocalDragPreview({ ...preview, dx: 12 });
      engine.setLocalDragPreview(null);
      expect(read()).toBeNull();
      vi.advanceTimersByTime(100);
      expect(read()).toBeNull();
      expect(send).toHaveBeenCalledTimes(3);
      expect(change).not.toHaveBeenCalled();
      expect(engine.undoManager.canUndo()).toBe(false);
    } finally {
      engine.destroy();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('reuses positions across moves and invalidates them on deletion', () => {
    const set = vi.fn();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a')] });
    const scene = { decoDisplays: new Map([['a', { container: { position: { set } } }]]),
      displaySync: { decorations: role.decorations, pending: new Set() }, decorationsById: new Map([['a', role.decorations[0]]])
    } as unknown as StageSceneState;
    const peer = { ...profile, clientId: 1, cursor: null, selectedIds: ['a'], dragPreview: preview };
    syncRemoteDrags(scene, role, [peer], null);
    const point = scene.remoteDragPositions!.get('a');
    const moved = { ...peer, dragPreview: { ...preview, dx: -21 } };
    syncRemoteDrags(scene, role, [moved], null);
    expect(scene.remoteDragPositions!.get('a')).toBe(point);
    expect(set).toHaveBeenLastCalledWith(-19, 8);
    syncRemoteDrags(scene, { ...role, decorations: [] }, [moved], null);
    expect(scene.remoteDragPositions?.size).toBe(0);
  });

  it('prioritizes local input, uses the latest peer and restores the current document on clear', () => {
    const set = vi.fn();
    const glow = vi.fn();
    const scene = {
      selectionDragVisualsById: new Map([['a', { position: { set: glow } }]]),
      selectionDragController: { position: { x: 2, y: 3 } },
      decoDisplays: new Map([['a', { container: { position: { set } } }]])
    } as unknown as StageSceneState;
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a', { x: 2, y: 3 })] });
    const peer = { ...profile, clientId: 1, cursor: null, selectedIds: ['a'], dragPreview: preview, dragOrder: 2 };
    const peers = [peer, { ...peer, clientId: 2, dragOrder: 1, dragPreview: { ...preview, dx: 30 } }];
    syncRemoteDrags(scene, role, peers, null);
    syncRemoteDrags(scene, role, peers, null);
    expect(set).toHaveBeenLastCalledWith(6, 8);
    expect(glow).toHaveBeenLastCalledWith(4, 5);
    syncRemoteDrags(scene, role, peers, { selectionIds: ['a'] } as DragState);
    expect(set).toHaveBeenCalledTimes(2);
    syncRemoteDrags(scene, role, peers, null);
    role.decorations[0].x = 12;
    syncRemoteDrags(scene, role, [], null);
    expect(set).toHaveBeenLastCalledWith(12, 3);
    expect(scene.remoteDragPositions?.size).toBe(0);
    syncRemoteDrags(scene, { ...role, decorations: [] }, peers, null);
    expect(scene.remoteDragPositions?.size).toBe(0);
  });
});

it('rejects stale, truncated and orphan moves and reuses 600 origins', () => {
  const drag = { ...preview, items: Array.from({ length: 600 }, (_, id) => ({ id: String(id), x: id, y: -id })) };
  const states = new Map<number, Motion>();
  const packet = (sequence: number, start: boolean, dx: number) => encodeMotion(11, {
    cursor: { x: 0.1, y: -1 }, sequence, dragPreview: { ...drag, dx }
  }, start).subarray(1);
  const start = packet(1, true, 1);
  const move = packet(2, false, 52.35);
  expect(move.byteLength).toBeLessThan(500);
  expect(decodeMotion(move, states)).toBeUndefined();
  expect(decodeMotion(start.slice(0,-1), states)).toBeUndefined();
  const initial = decodeMotion(start, states)!;
  states.set(11, initial);
  const next = decodeMotion(move, states)!;
  expect(next.dragPreview?.items).toBe(initial.dragPreview?.items);
  expect(next.dragPreview?.dx).toBe(52.35);
  states.set(11, next);
  expect(decodeMotion(start, states)).toBeUndefined();
  expect(decodeMotion(move, states)).toBeUndefined();
  expect(decodeMotion(packet(3, false, Infinity), states)).toBeUndefined();
});

it('holds only the latest motion until low water and never queues the end', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  const engine = new CollabSessionEngine({
    roomId: 'water', transportMode: 'local', profile,
    callbacks: { onStatusChange: vi.fn(), onPeersChange: vi.fn(), onRemoteRoleChange: vi.fn() }
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    let bytes = 70000;
    const transport = engine['transport']!;
    transport.bufferedAmount = () => bytes;
    const send = vi.spyOn(transport, 'send');
    engine.setLocalDragPreview(preview);
    engine.setLocalDragPreview({ ...preview, dx: 9 });
    vi.advanceTimersByTime(33);
    bytes = 24000;
    engine.setLocalDragPreview({ ...preview, dx: 10 });
    vi.advanceTimersByTime(33);
    expect(send).toHaveBeenCalledTimes(1);
    bytes = 0;
    vi.advanceTimersByTime(33);
    expect(send).toHaveBeenCalledTimes(2);
    const start = decodeMotion(send.mock.calls[0][0].subarray(1), new Map())!;
    expect(decodeMotion(send.mock.calls[1][0].subarray(1), new Map([[start.client,start]]))?.dragPreview?.dx).toBe(10);
    bytes = 70000;
    engine.setLocalDragPreview({ ...preview, dx: 13 });
    engine.setLocalDragPreview(null);
    vi.advanceTimersByTime(99);
    expect(send).toHaveBeenCalledTimes(3);
    expect(decodeMotion(send.mock.calls[2][0].subarray(1),new Map())?.dragPreview).toBeNull();
  } finally {
    engine.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('answers a returning client once even when Awareness reports an update', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  const engine = new CollabSessionEngine({
    roomId: 'reentry', transportMode: 'local', profile,
    callbacks: { onStatusChange: vi.fn(), onPeersChange: vi.fn(), onRemoteRoleChange: vi.fn() }
  });
  const doc = new Y.Doc();
  const peer = new awarenessProtocol.Awareness(doc);
  try {
    await vi.advanceTimersByTimeAsync(0);
    engine.setLocalDragPreview(preview);
    const send = vi.spyOn(engine['transport']!, 'send');
    const announce = (name: string) => {
      peer.setLocalState({ name, live: 1 });
      const payload = awarenessProtocol.encodeAwarenessUpdate(peer, [doc.clientID]);
      awarenessProtocol.applyAwarenessUpdate(engine.awareness, payload, 'remote-sync');
    };
    announce('Bob');
    expect(send.mock.calls.map(([frame]) => frame[0])).toEqual([1, 3]);
    awarenessProtocol.removeAwarenessStates(engine.awareness, [doc.clientID], 'remote-sync');
    send.mockClear();
    announce('Bob');
    expect(send.mock.calls.map(([frame]) => frame[0])).toEqual([1, 3]);
    announce('Bob renamed');
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    peer.destroy();
    doc.destroy();
    engine.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
