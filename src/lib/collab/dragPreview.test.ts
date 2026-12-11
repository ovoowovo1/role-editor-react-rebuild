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
      const read = () => engine.awareness.getLocalState()?.dragPreview;
      engine.setLocalDragPreview(preview);
      expect(read()).toEqual(preview);
      engine.setLocalDragPreview({ ...preview, dx: 10 });
      engine.setLocalDragPreview({ ...preview, dx: 11 });
      vi.advanceTimersByTime(32);
      expect(read().dx).toBe(4);
      vi.advanceTimersByTime(1);
      expect(read().dx).toBe(11);
      engine.setLocalDragPreview({ ...preview, dx: 12 });
      engine.setLocalDragPreview(null);
      expect(read()).toBeNull();
      vi.advanceTimersByTime(100);
      expect(read()).toBeNull();
      expect(change).not.toHaveBeenCalled();
      expect(engine.undoManager.canUndo()).toBe(false);
    } finally {
      engine.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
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
