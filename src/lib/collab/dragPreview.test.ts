import { describe, expect, it, vi } from 'vitest';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import { syncRemoteDrags } from '../../components/character-stage/remoteDrag';
import type { DragState, StageSceneState } from '../../components/character-stage/types';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { nextTransformPreview } from '../editor/transformPreviewDraft';
import { CollabSessionEngine } from './collabSession';
import { decodeMotion, encodeMotion, type Motion } from './livePresence';

const preview = { dragId: '1', items: [{ id: 'a', x: 2, y: 3 }], dx: 4, dy: 5 };
const profile = { name: 'Alice', color: '#ff0000' };

it('uses one immutable origin list for exact translations and restarts after a snapshot', () => {
  const baseline = [
    { id: 'a', x: 0, y: 4, rotation: 15, scaleX: -1, scaleY: 1 },
    { id: 'b', x: 8, y: -2, rotation: 0, scaleX: 1, scaleY: 1 }
  ];
  const shifted = (dx: number) => baseline.map(item => ({ ...item, x: item.x + dx }));
  let sequence = 0;
  const id = () => String(++sequence);
  const start = nextTransformPreview(null, shifted(5), baseline, id)!;
  const move = nextTransformPreview(start, shifted(11), baseline, id)!;
  expect(start).toEqual({
    dragId: '1',
    items: [
      { id: 'a', x: 0, y: 4 },
      { id: 'b', x: 8, y: -2 }
    ],
    dx: 5,
    dy: 0
  });
  expect(move).toEqual({ ...start, dx: 11 });
  expect(move.items).toBe(start.items);

  const uneven = shifted(12);
  uneven[1].x -= 0.125;
  const snapshot = nextTransformPreview(move, uneven, baseline, id)!;
  expect(snapshot).toEqual({ dragId: '2', items: uneven, dx: 0, dy: 0, transform: true });
  const resumed = nextTransformPreview(snapshot, shifted(14), baseline, id)!;
  expect(resumed.dragId).toBe('3');
  expect(resumed.transform).toBeUndefined();
  const resized = shifted(15);
  resized[0].scaleX = -2;
  expect(nextTransformPreview(resumed, resized, baseline, id)?.transform).toBe(true);
  expect(nextTransformPreview(resumed, [shifted(16)[0]], baseline, id)?.dragId).not.toBe(resumed.dragId);
  const decimals = shifted(0.1);
  decimals[0].x = 0.100000000000001;
  expect(nextTransformPreview(resumed, decimals, baseline, id)?.transform).toBe(true);
});

it('clears only the matching preview source and discards queued inspector moves on cancellation', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  const engine = new CollabSessionEngine({
    roomId: 'compact-inspector',
    transportMode: 'local',
    profile,
    callbacks: { onStatusChange: vi.fn(), onPeersChange: vi.fn(), onRemoteRoleChange: vi.fn() }
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const transport = engine['transport']!;
    const packets: Motion[] = [];
    const decoded = new Map<number, Motion>();
    vi.spyOn(transport, 'send').mockImplementation(frame => {
      if (frame[0] !== 3 && frame[0] !== 5) return;
      const packet = decodeMotion(frame.subarray(1), decoded)!;
      decoded.set(packet.client, packet);
      packets.push(packet);
    });
    engine.setLocalTransformPreview(preview);
    engine.setLocalDragPreview(null);
    engine.setLocalTransformPreview({ ...preview, dx: 10 });
    vi.advanceTimersByTime(33);
    expect(packets.map(packet => packet.dragPreview?.dx)).toEqual([4, 10]);
    let buffered = 70_000;
    transport.bufferedAmount = () => buffered;
    engine.setLocalTransformPreview({ ...preview, dragId: 'new-origin', dx: 15 });
    vi.advanceTimersByTime(66);
    expect(packets.map(packet => packet.dragPreview?.dx)).toEqual([4, 10]);
    engine.setLocalTransformPreview(null);
    buffered = 0;
    vi.advanceTimersByTime(66);
    expect(packets.map(packet => packet.dragPreview?.dx)).toEqual([4, 10, undefined]);

    engine.setLocalDragPreview({ ...preview, dragId: 'canvas' });
    engine.setLocalTransformPreview(null);
    expect(packets.at(-1)?.dragPreview?.dragId).toBe('canvas');
    engine.setLocalDragPreview(null);
    expect(packets.at(-1)?.dragPreview).toBeNull();
  } finally {
    engine.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('throttles absolute transform previews and clears the pending frame without writing to Yjs', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
  const engine = new CollabSessionEngine({
    roomId: 'transform-preview',
    transportMode: 'local',
    profile,
    callbacks: { onStatusChange: vi.fn(), onPeersChange: vi.fn(), onRemoteRoleChange: vi.fn() }
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const change = vi.fn();
    engine.doc.on('update', change);
    const packets: Motion[] = [];
    vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(frame => {
      if (frame[0] === 3) packets.push(decodeMotion(frame.subarray(1), new Map())!);
    });
    const update = (rotation: number) =>
      engine.setLocalTransformPreview({
        transform: true,
        dragId: 'transform:1',
        dx: 0,
        dy: 0,
        items: [{ id: 'a', x: 0.675, y: -8.35, rotation, scaleX: -0.123456789, scaleY: 1.6 }]
      });
    update(12);
    update(24);
    update(36);
    vi.advanceTimersByTime(32);
    expect(packets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(packets[1].dragPreview).toEqual({
      transform: true,
      dragId: 'transform:1',
      dx: 0,
      dy: 0,
      items: [{ id: 'a', x: 0.675, y: -8.35, rotation: 36, scaleX: -0.123456789, scaleY: 1.6 }]
    });
    update(48);
    engine.setLocalTransformPreview(null);
    vi.advanceTimersByTime(66);
    expect(packets).toHaveLength(3);
    expect(packets[2].dragPreview).toBeNull();
    expect(change).not.toHaveBeenCalled();
    expect(engine.undoManager.canUndo()).toBe(false);
  } finally {
    engine.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe('collaboration drag previews', () => {
  it('coalesces moves over 33ms and clears pending awareness without a document transaction', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
    const engine = new CollabSessionEngine({
      roomId: 'drag-test',
      transportMode: 'local',
      profile,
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

  it('sends a paired drag start immediately and discards its queued cursor on finish', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ hasPassword: false, passwordHash: null }) });
    const engine = new CollabSessionEngine({
      roomId: 'combined-presence',
      transportMode: 'local',
      profile,
      callbacks: { onStatusChange: vi.fn(), onPeersChange: vi.fn(), onRemoteRoleChange: vi.fn() }
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const motions = new Map<number, Motion>();
      const packets: Motion[] = [];
      vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(frame => {
        if (frame[0] !== 3) return;
        const next = decodeMotion(frame.subarray(1), motions)!;
        motions.set(next.client, next);
        packets.push(next);
      });
      engine.setLocalCursor({ x: 1, y: 2 });
      engine.setLocalDragPreview(preview, { x: 4, y: 5 });
      expect(packets).toHaveLength(2);
      expect(packets[1]).toMatchObject({ cursor: { x: 4, y: 5 }, dragPreview: preview });
      vi.advanceTimersByTime(14);
      engine.setLocalDragPreview({ ...preview, dx: 6 }, { x: 6, y: 5 });
      vi.advanceTimersByTime(14);
      engine.setLocalDragPreview({ ...preview, dx: 7 }, { x: 7, y: 5 });
      vi.advanceTimersByTime(6);
      expect(packets).toHaveLength(2);
      engine.setLocalDragPreview({ ...preview, dx: 8 }, { x: 8, y: 5 });
      expect(packets[2]).toMatchObject({ cursor: { x: 8, y: 5 }, dragPreview: { dx: 8 } });
      engine.setLocalDragPreview({ ...preview, dx: 9 }, { x: 9, y: 5 });
      vi.advanceTimersByTime(33);
      expect(packets[3]).toMatchObject({ cursor: { x: 9, y: 5 }, dragPreview: { dx: 9 } });
      engine.setLocalDragPreview({ ...preview, dx: 10 }, { x: 10, y: 5 });
      engine.setLocalDragPreview(null);
      vi.advanceTimersByTime(66);
      expect(packets).toHaveLength(5);
      expect(packets[4]).toMatchObject({ cursor: { x: 9, y: 5 }, dragPreview: null });
    } finally {
      engine.destroy();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('reuses positions across moves and invalidates them on deletion', () => {
    const set = vi.fn();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a')] });
    const scene = {
      decoDisplays: new Map([['a', { container: { position: { set } } }]]),
      displaySync: { decorations: role.decorations, pending: new Set() },
      decorationsById: new Map([['a', role.decorations[0]]])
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

  it('keeps the latest overlapping translation when an older peer only changes cursor', () => {
    const shared = vi.fn();
    const separate = vi.fn();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')] });
    const scene = {
      decoDisplays: new Map([
        ['a', { container: { position: { set: shared } } }],
        ['b', { container: { position: { set: separate } } }]
      ])
    } as unknown as StageSceneState;
    const peer = (clientId: number, id: string, dx: number) => ({
      ...profile,
      clientId,
      cursor: null,
      selectedIds: [id],
      dragOrder: clientId,
      dragPreview: { dragId: String(clientId), items: [{ id, x: 0, y: 0 }], dx, dy: 0 }
    });
    const a = peer(1, 'a', 10);
    const b = peer(2, 'a', 20);
    const c = peer(3, 'b', 30);
    syncRemoteDrags(scene, role, [a, b, c], null, true);
    expect(shared).toHaveBeenLastCalledWith(20, 0);
    shared.mockClear();
    separate.mockClear();

    const cursor = { ...a, cursor: { x: 1, y: 1 }, dragPreview: { ...a.dragPreview } };
    const moved = { ...c, dragOrder: 4, dragPreview: { ...c.dragPreview, dx: 40 } };
    syncRemoteDrags(scene, role, [cursor, b, moved], null, true);
    expect(scene.remoteDragPositions?.get('a')).toEqual({ x: 20, y: 0 });
    expect(shared).not.toHaveBeenCalled();
    expect(separate.mock.calls).toEqual([[40, 0]]);

    const newerA = { ...cursor, dragOrder: 5, dragPreview: { ...a.dragPreview, dx: 25 } };
    const newestB = { ...b, dragOrder: 6, dragPreview: { ...b.dragPreview, dx: 35 } };
    syncRemoteDrags(scene, role, [newerA, newestB, moved], null, true);
    expect(shared.mock.calls).toEqual([[35, 0]]);
    syncRemoteDrags(scene, role, [newerA, moved], null, true);
    expect(shared).toHaveBeenLastCalledWith(25, 0);
  });

  it('updates shared ownership on a stationary peer order change and repairs private visuals after display sync', () => {
    const shared = vi.fn();
    const privatePoint = vi.fn();
    const role = makeRoleDocument({ decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')] });
    const scene = {
      decoDisplays: new Map([
        ['a', { container: { position: { set: shared } } }],
        ['b', { container: { position: { set: privatePoint } } }]
      ])
    } as unknown as StageSceneState;
    const first = {
      ...profile,
      clientId: 1,
      cursor: null,
      selectedIds: ['a', 'b'],
      dragOrder: 1,
      dragPreview: { ...preview, items: [...preview.items, { id: 'b', x: 6, y: 7 }] }
    };
    const second = {
      ...first,
      clientId: 2,
      selectedIds: ['a'],
      dragOrder: 2,
      dragPreview: { ...preview, dx: 10 }
    };
    syncRemoteDrags(scene, role, [first, second], null, true);
    const positions = scene.remoteDragPositions;
    expect(shared).toHaveBeenLastCalledWith(12, 8);
    expect(privatePoint).toHaveBeenLastCalledWith(10, 12);
    privatePoint.mockClear();

    const firstLatest = { ...first, dragOrder: 3 };
    syncRemoteDrags(scene, role, [firstLatest, second], null, true);
    expect(scene.remoteDragPositions).toBe(positions);
    expect(shared).toHaveBeenLastCalledWith(6, 8);
    expect(privatePoint).not.toHaveBeenCalled();

    syncRemoteDrags(scene, role, [firstLatest, second], null);
    expect(privatePoint.mock.calls).toEqual([[10, 12]]);
    syncRemoteDrags(scene, role, [second], null, true);
    expect(shared).toHaveBeenLastCalledWith(12, 8);
    expect(privatePoint).toHaveBeenLastCalledWith(role.decorations[1].x, role.decorations[1].y);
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
  const packet = (sequence: number, start: boolean, dx: number) =>
    encodeMotion(
      11,
      {
        cursor: { x: 0.1, y: -1 },
        sequence,
        dragPreview: { ...drag, dx }
      },
      start
    ).subarray(1);
  const start = packet(1, true, 1);
  const move = packet(2, false, 52.35);
  expect(move.byteLength).toBeLessThan(500);
  expect(decodeMotion(move, states)).toBeUndefined();
  expect(decodeMotion(start.slice(0, -1), states)).toBeUndefined();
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
    roomId: 'water',
    transportMode: 'local',
    profile,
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
    expect(decodeMotion(send.mock.calls[1][0].subarray(1), new Map([[start.client, start]]))?.dragPreview?.dx).toBe(10);
    bytes = 70000;
    engine.setLocalDragPreview({ ...preview, dx: 13 });
    engine.setLocalDragPreview(null);
    vi.advanceTimersByTime(99);
    expect(send).toHaveBeenCalledTimes(3);
    expect(decodeMotion(send.mock.calls[2][0].subarray(1), new Map())?.dragPreview).toBeNull();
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
    roomId: 'reentry',
    transportMode: 'local',
    profile,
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
