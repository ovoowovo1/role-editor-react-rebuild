import { describe, expect, it, vi } from 'vitest';
import type { PinOutlineDraft, PinOutlineInteractionMode } from '../../types/pinOutline';
import { beginPinOutlinePointerDown, commitPinOutlinePointerUp, updatePinOutlineHover, updatePinOutlinePointerMove } from './pinOutlineInteractions';
import type { StageRuntimeRefs } from './types';

function makeMockRefs(initialDraft: PinOutlineDraft, mode: PinOutlineInteractionMode = 'add', stageScale = 1) {
  const onPinOutlineDraftChange = vi.fn();
  const mockCanvas = { style: { cursor: '' } } as unknown as HTMLCanvasElement;
  const mockGraphic = {
    clear: vi.fn(),
    beginFill: vi.fn(),
    endFill: vi.fn(),
    lineStyle: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    drawCircle: vi.fn()
  };
  const mockOverlay = { visible: false, eventMode: 'none' };
  const refs = {
    sceneRef: {
      current: {
        disguiseRoot: {
          toLocal: (pt: { x: number; y: number }) => ({ x: pt.x / stageScale, y: pt.y / stageScale }),
          toGlobal: (pt: { x: number; y: number }) => ({ x: pt.x * stageScale, y: pt.y * stageScale })
        },
        pinOutlineOverlay: mockOverlay,
        pinOutlineGraphic: mockGraphic
      }
    },
    pinOutlineRef: {
      current: {
        mode,
        draft: initialDraft,
        hoveredTarget: null
      }
    },
    pinOutlineDragRef: { current: null },
    stageScaleRef: { current: stageScale },
    facingQuarterTurnsRef: { current: 0 },
    canvasViewRef: { current: mockCanvas },
    callbacksRef: {
      current: {
        onPinOutlineDraftChange
      }
    }
  } as unknown as StageRuntimeRefs;

  return { refs, onPinOutlineDraftChange, mockCanvas };
}

describe('pinOutlineInteractions V2', () => {
  it('places a new pin on empty stage click in add mode and allows immediate press-and-drag', () => {
    const { refs, onPinOutlineDraftChange } = makeMockRefs(
      {
        pins: [],
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      'add'
    );

    const handled = beginPinOutlinePointerDown({ button: 0, shiftKey: false }, { x: 12.34, y: -8.5 }, refs);
    expect(handled).toBe(true);
    expect(refs.pinOutlineDragRef?.current?.isNewPin).toBe(true);

    // Drag immediately before releasing mouse
    updatePinOutlinePointerMove({ x: 20, y: -4 }, refs);
    commitPinOutlinePointerUp(refs);

    expect(onPinOutlineDraftChange).toHaveBeenCalledTimes(1);
    const [nextDraft, opts] = onPinOutlineDraftChange.mock.calls[0];
    expect((nextDraft as PinOutlineDraft).pins).toHaveLength(1);
    expect((nextDraft as PinOutlineDraft).pins[0]).toMatchObject({ x: 20, y: -4 });
    expect(opts).toEqual({ recordHistory: true });
  });

  it('uses screen-space 16px grab radius at high zoom and records history only when moved', () => {
    const { refs, onPinOutlineDraftChange } = makeMockRefs(
      {
        pins: [
          { id: 'p1', x: 10, y: 10 },
          { id: 'p2', x: 30, y: 10 },
          { id: 'p3', x: 20, y: 30 }
        ],
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      'edit',
      4
    );

    // p1 is at screen (40, 40). Clicking at (52, 40) is 12px away (< 16px grab radius!)
    beginPinOutlinePointerDown({ button: 0, shiftKey: false }, { x: 52, y: 40 }, refs);
    expect(refs.pinOutlineDragRef?.current?.kind).toBe('pin');
    expect(refs.pinOutlineDragRef?.current?.pinId).toBe('p1');

    // Click without moving -> recordHistory: false
    commitPinOutlinePointerUp(refs);
    expect(onPinOutlineDraftChange).toHaveBeenLastCalledWith(expect.anything(), { recordHistory: false });

    // Drag to screen (60, 48) -> local (15, 12), recordHistory: true
    beginPinOutlinePointerDown({ button: 0, shiftKey: false }, { x: 40, y: 40 }, refs);
    updatePinOutlinePointerMove({ x: 60, y: 48 }, refs);
    commitPinOutlinePointerUp(refs);
    const [committed, opts] = onPinOutlineDraftChange.mock.calls[1];
    expect((committed as PinOutlineDraft).pins[0]).toMatchObject({ id: 'p1', x: 15, y: 12 });
    expect(opts).toEqual({ recordHistory: true });
  });

  it('ignores empty canvas clicks in edit mode so users never spawn stray pins', () => {
    const { refs, onPinOutlineDraftChange } = makeMockRefs(
      {
        pins: [{ id: 'p1', x: 0, y: 0 }],
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      'edit'
    );

    beginPinOutlinePointerDown({ button: 0, shiftKey: false }, { x: 100, y: 100 }, refs);
    commitPinOutlinePointerUp(refs);
    expect(onPinOutlineDraftChange).not.toHaveBeenCalled();
    expect(refs.pinOutlineRef?.current.draft.pins).toHaveLength(1);
  });

  it('updates hover target and cursor over pins, edges, and empty stage', () => {
    const { refs, mockCanvas } = makeMockRefs(
      {
        pins: [
          { id: 'p1', x: 0, y: 0 },
          { id: 'p2', x: 60, y: 0 },
          { id: 'p3', x: 30, y: 60 }
        ],
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      'add'
    );

    updatePinOutlineHover({ x: 4, y: 4 }, refs);
    expect(refs.pinOutlineRef?.current.hoveredTarget).toEqual({ kind: 'pin', pinId: 'p1' });
    expect(mockCanvas.style.cursor).toBe('grab');

    updatePinOutlineHover({ x: 30, y: 2 }, refs);
    expect(refs.pinOutlineRef?.current.hoveredTarget).toEqual({ kind: 'edge', pinId: 'p1' });
    expect(mockCanvas.style.cursor).toBe('pointer');

    updatePinOutlineHover({ x: 200, y: 200 }, refs);
    expect(refs.pinOutlineRef?.current.hoveredTarget).toBeNull();
    expect(mockCanvas.style.cursor).toBe('crosshair');
  });

  it('inserts a pin on Shift+Click edge and deletes a pin on right-click', () => {
    const { refs, onPinOutlineDraftChange } = makeMockRefs(
      {
        pins: [
          { id: 'p1', x: 0, y: 0 },
          { id: 'p2', x: 60, y: 0 },
          { id: 'p3', x: 30, y: 60 }
        ],
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      'add'
    );

    // Shift+Click on edge p1 -> p2
    beginPinOutlinePointerDown({ button: 0, shiftKey: true }, { x: 30, y: 0 }, refs);
    commitPinOutlinePointerUp(refs);
    const afterInsert = onPinOutlineDraftChange.mock.calls[0][0] as PinOutlineDraft;
    expect(afterInsert.pins).toHaveLength(4);
    expect(onPinOutlineDraftChange.mock.calls[0][1]).toEqual({ recordHistory: true });

    // Right-click on p1 deletes p1
    beginPinOutlinePointerDown({ button: 2, shiftKey: false }, { x: 0, y: 0 }, refs);
    const afterDelete = onPinOutlineDraftChange.mock.calls[1][0] as PinOutlineDraft;
    expect(afterDelete.pins.some(p => p.id === 'p1')).toBe(false);
    expect(onPinOutlineDraftChange.mock.calls[1][1]).toEqual({ recordHistory: true });
  });
});
