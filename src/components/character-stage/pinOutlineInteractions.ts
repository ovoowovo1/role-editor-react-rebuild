import type { FederatedPointerEvent } from 'pixi.js';
import type { PinOutlineDraft, PinPoint } from '../../types/pinOutline';
import { createId, round } from '../../lib/math';
import {
  defaultCurveControlPoint,
  distancePointToSegmentSquared,
  getEdgeConfig,
  pointInPolygon,
  samplePinOutlineBoundary
} from '../../lib/conversion/pinOutlineGeometry';
import { clampPointInsidePolygon } from '../../lib/conversion/blackAreaFillGeometry';
import { drawPinOutlineOverlay } from './stageOverlayVisuals';
import type { PinOutlineHoverTarget, StagePointerPosition, StageRuntimeRefs, StageSceneState } from './types';

const PIN_HIT_SCREEN_PX = 16;
const EDGE_HIT_SCREEN_PX = 10;

function hitScale(refs: StageRuntimeRefs): number {
  const raw = refs.stageScaleRef?.current ?? 1;
  return Math.max(1, Number.isFinite(raw) ? raw : 1);
}

function facingTurns(refs: StageRuntimeRefs): number {
  return refs.facingQuarterTurnsRef?.current ?? 0;
}

function toGlobalScreenPoint(
  scene: StageSceneState,
  localPt: { x: number; y: number }
): { x: number; y: number } {
  const root = scene.disguiseRoot as { toGlobal?: (pt: { x: number; y: number }) => { x: number; y: number } };
  if (typeof root.toGlobal === 'function') {
    const out = root.toGlobal(localPt);
    return { x: out.x, y: out.y };
  }
  return localPt;
}

function setStageCursor(refs: StageRuntimeRefs, cursor: string): void {
  const canvas = refs.canvasViewRef?.current;
  if (canvas && canvas.style.cursor !== cursor) {
    canvas.style.cursor = cursor;
  }
}

function removePinFromDraft(draft: PinOutlineDraft, pinId: string): PinOutlineDraft {
  const pins = draft.pins.filter((pin) => pin.id !== pinId);
  const edgesByPinId = { ...draft.edgesByPinId };
  delete edgesByPinId[pinId];
  return {
    pins,
    edgesByPinId,
    selectedPinId: draft.selectedPinId === pinId ? (pins[0]?.id ?? null) : draft.selectedPinId,
    selectedEdgePinId: draft.selectedEdgePinId === pinId ? (pins[0]?.id ?? null) : draft.selectedEdgePinId
  };
}

function insertPinOnEdge(
  draft: PinOutlineDraft,
  edgeIndex: number,
  x: number,
  y: number
): { draft: PinOutlineDraft; newPinId: string } {
  const newPin: PinPoint = {
    id: createId('pin'),
    x: round(x, 2),
    y: round(y, 2)
  };
  const pins = [
    ...draft.pins.slice(0, edgeIndex + 1),
    newPin,
    ...draft.pins.slice(edgeIndex + 1)
  ];
  const sourcePinId = draft.pins[edgeIndex].id;
  const edgesByPinId = { ...draft.edgesByPinId };
  if (edgesByPinId[sourcePinId]?.mode === 'curve') {
    edgesByPinId[sourcePinId] = { mode: 'line' };
  }
  return {
    newPinId: newPin.id,
    draft: {
      pins,
      edgesByPinId,
      selectedPinId: newPin.id,
      selectedEdgePinId: sourcePinId
    }
  };
}

interface HitResult {
  target: PinOutlineHoverTarget;
  edgeIndex?: number;
  projLocalX?: number;
  projLocalY?: number;
}

function hitTestPinOutlineScreenSpace(
  scene: StageSceneState,
  draft: PinOutlineDraft,
  global: StagePointerPosition
): HitResult | null {
  const pins = draft.pins;
  const pinHitSq = PIN_HIT_SCREEN_PX * PIN_HIT_SCREEN_PX;
  const edgeHitSq = EDGE_HIT_SCREEN_PX * EDGE_HIT_SCREEN_PX;

  // 1. Bezier control handles (highest priority so handles near pins are easy to grab).
  if (pins.length >= 2) {
    const edgeCount = pins.length >= 3 ? pins.length : 1;
    let bestCtrlPinId: string | null = null;
    let bestDistSq = pinHitSq;
    for (let i = 0; i < edgeCount; i += 1) {
      const a = pins[i];
      const b = pins[(i + 1) % pins.length];
      const cfg = getEdgeConfig(draft, a.id);
      if (cfg.mode !== 'curve') continue;
      const fallback = defaultCurveControlPoint(a, b);
      const cx = Number.isFinite(cfg.controlX) ? (cfg.controlX as number) : fallback.x;
      const cy = Number.isFinite(cfg.controlY) ? (cfg.controlY as number) : fallback.y;
      const gPt = toGlobalScreenPoint(scene, { x: cx, y: cy });
      const distSq = (global.x - gPt.x) ** 2 + (global.y - gPt.y) ** 2;
      if (distSq <= bestDistSq) {
        bestDistSq = distSq;
        bestCtrlPinId = a.id;
      }
    }
    if (bestCtrlPinId) {
      return { target: { kind: 'control', pinId: bestCtrlPinId } };
    }
  }

  // 2. Existing pins (closest within 16px screen radius).
  let bestPinId: string | null = null;
  let bestPinDistSq = pinHitSq;
  for (let i = 0; i < pins.length; i += 1) {
    const pin = pins[i];
    const gPt = toGlobalScreenPoint(scene, pin);
    const distSq = (global.x - gPt.x) ** 2 + (global.y - gPt.y) ** 2;
    if (distSq <= bestPinDistSq) {
      bestPinDistSq = distSq;
      bestPinId = pin.id;
    }
  }
  if (bestPinId) {
    return { target: { kind: 'pin', pinId: bestPinId } };
  }

  // 3. Edges (10px screen radius).
  if (pins.length >= 2) {
    const sampled = samplePinOutlineBoundary(draft, 1.2);
    let bestEdgeIdx = -1;
    let bestDistSq = edgeHitSq;
    let bestLocalX = 0;
    let bestLocalY = 0;

    for (let edgeIdx = 0; edgeIdx < sampled.edges.length; edgeIdx += 1) {
      const edge = sampled.edges[edgeIdx];
      for (let i = 0; i < edge.points.length - 1; i += 1) {
        const a = edge.points[i];
        const b = edge.points[i + 1];
        const ga = toGlobalScreenPoint(scene, a);
        const gb = toGlobalScreenPoint(scene, b);
        const hit = distancePointToSegmentSquared(global.x, global.y, ga.x, ga.y, gb.x, gb.y);
        if (hit.distSq < bestDistSq) {
          bestDistSq = hit.distSq;
          bestEdgeIdx = edgeIdx;
          bestLocalX = a.x + (b.x - a.x) * hit.t;
          bestLocalY = a.y + (b.y - a.y) * hit.t;
        }
      }
    }

    if (bestEdgeIdx >= 0) {
      return {
        target: { kind: 'edge', pinId: pins[bestEdgeIdx].id },
        edgeIndex: bestEdgeIdx,
        projLocalX: bestLocalX,
        projLocalY: bestLocalY
      };
    }
  }

  return null;
}

export function updatePinOutlineHover(
  global: StagePointerPosition,
  refs: StageRuntimeRefs
): boolean {
  const pinState = refs.pinOutlineRef?.current;
  const currentScene = refs.sceneRef.current;
  if (!pinState || pinState.mode === 'off' || !currentScene) return false;
  if (refs.pinOutlineDragRef?.current) return false;

  const hit = hitTestPinOutlineScreenSpace(currentScene, pinState.draft, global);
  const nextHover = hit?.target ?? null;
  const prevHover = pinState.hoveredTarget ?? null;

  const localForCursor = currentScene.disguiseRoot.toLocal(global);
  const constrained = pinState.constrainPolygon;
  const blockedAdd =
    pinState.mode === 'add' &&
    !nextHover &&
    constrained != null &&
    (constrained.length < 3 || !pointInPolygon(localForCursor.x, localForCursor.y, constrained));

  const cursor =
    nextHover?.kind === 'pin' || nextHover?.kind === 'control'
      ? 'grab'
      : nextHover?.kind === 'edge'
        ? 'pointer'
        : blockedAdd
          ? 'not-allowed'
          : pinState.mode === 'add'
            ? 'crosshair'
            : 'default';
  setStageCursor(refs, cursor);

  if (prevHover?.kind === nextHover?.kind && prevHover?.pinId === nextHover?.pinId) {
    return false;
  }

  pinState.hoveredTarget = nextHover;
  drawPinOutlineOverlay(currentScene, pinState, hitScale(refs), facingTurns(refs));
  return true;
}

export function beginPinOutlinePointerDown(
  event: Pick<FederatedPointerEvent, 'button' | 'shiftKey'>,
  global: StagePointerPosition,
  refs: StageRuntimeRefs
): boolean {
  const pinState = refs.pinOutlineRef?.current;
  if (!pinState || pinState.mode === 'off') return false;
  const currentScene = refs.sceneRef.current;
  if (!currentScene) return true;

  const scale = hitScale(refs);
  const turns = facingTurns(refs);
  const draft = pinState.draft;
  const hit = hitTestPinOutlineScreenSpace(currentScene, draft, global);

  // 1. Hit Bezier control handle -> drag immediately.
  if (hit?.target.kind === 'control' && event.button !== 2) {
    const nextDraft: PinOutlineDraft = {
      ...draft,
      selectedEdgePinId: hit.target.pinId
    };
    if (refs.pinOutlineDragRef) {
      refs.pinOutlineDragRef.current = {
        kind: 'control',
        pinId: hit.target.pinId,
        draft: nextDraft,
        moved: false
      };
    }
    pinState.draft = nextDraft;
    pinState.hoveredTarget = hit.target;
    setStageCursor(refs, 'grabbing');
    drawPinOutlineOverlay(currentScene, pinState, scale, turns);
    return true;
  }

  // 2. Hit existing pin -> right-click deletes, left-click selects & starts dragging immediately.
  if (hit?.target.kind === 'pin') {
    if (event.button === 2) {
      const nextDraft = removePinFromDraft(draft, hit.target.pinId);
      pinState.draft = nextDraft;
      pinState.hoveredTarget = null;
      drawPinOutlineOverlay(currentScene, pinState, scale, turns);
      refs.callbacksRef.current.onPinOutlineDraftChange?.(nextDraft, { recordHistory: true });
      return true;
    }
    const nextDraft: PinOutlineDraft = {
      ...draft,
      selectedPinId: hit.target.pinId,
      selectedEdgePinId: hit.target.pinId
    };
    if (refs.pinOutlineDragRef) {
      refs.pinOutlineDragRef.current = {
        kind: 'pin',
        pinId: hit.target.pinId,
        draft: nextDraft,
        moved: false
      };
    }
    pinState.draft = nextDraft;
    pinState.hoveredTarget = hit.target;
    setStageCursor(refs, 'grabbing');
    drawPinOutlineOverlay(currentScene, pinState, scale, turns);
    return true;
  }

  if (event.button === 2) {
    return true;
  }

  // 3. Hit edge -> Shift+Click inserts & starts dragging new pin; normal click selects edge.
  if (hit?.target.kind === 'edge' && hit.edgeIndex !== undefined) {
    if (event.shiftKey) {
      let insX = hit.projLocalX ?? 0;
      let insY = hit.projLocalY ?? 0;
      if (pinState.constrainPolygon && pinState.constrainPolygon.length >= 3) {
        const clamped = clampPointInsidePolygon(insX, insY, pinState.constrainPolygon);
        insX = clamped.x;
        insY = clamped.y;
      }
      const inserted = insertPinOnEdge(
        draft,
        hit.edgeIndex,
        insX,
        insY
      );
      if (refs.pinOutlineDragRef) {
        refs.pinOutlineDragRef.current = {
          kind: 'pin',
          pinId: inserted.newPinId,
          draft: inserted.draft,
          moved: false,
          isNewPin: true
        };
      }
      pinState.draft = inserted.draft;
      pinState.hoveredTarget = { kind: 'pin', pinId: inserted.newPinId };
      setStageCursor(refs, 'grabbing');
      drawPinOutlineOverlay(currentScene, pinState, scale, turns);
      return true;
    }
    const nextDraft: PinOutlineDraft = {
      ...draft,
      selectedEdgePinId: hit.target.pinId
    };
    pinState.draft = nextDraft;
    drawPinOutlineOverlay(currentScene, pinState, scale, turns);
    refs.callbacksRef.current.onPinOutlineDraftChange?.(nextDraft, { recordHistory: false });
    return true;
  }

  // 4. Empty canvas click: only spawn a new pin in 'add' mode, and immediately allow press-and-drag!
  if (pinState.mode !== 'add') {
    return true;
  }

  const local = currentScene.disguiseRoot.toLocal(global);
  if (pinState.constrainPolygon != null) {
    if (pinState.constrainPolygon.length < 3 || !pointInPolygon(local.x, local.y, pinState.constrainPolygon)) {
      return true;
    }
  }
  const newPin: PinPoint = {
    id: createId('pin'),
    x: round(local.x, 2),
    y: round(local.y, 2)
  };
  const nextDraft: PinOutlineDraft = {
    ...draft,
    pins: [...draft.pins, newPin],
    selectedPinId: newPin.id,
    selectedEdgePinId: draft.pins.length >= 1 ? draft.pins[draft.pins.length - 1].id : newPin.id
  };
  if (refs.pinOutlineDragRef) {
    refs.pinOutlineDragRef.current = {
      kind: 'pin',
      pinId: newPin.id,
      draft: nextDraft,
      moved: false,
      isNewPin: true
    };
  }
  pinState.draft = nextDraft;
  pinState.hoveredTarget = { kind: 'pin', pinId: newPin.id };
  setStageCursor(refs, 'grabbing');
  drawPinOutlineOverlay(currentScene, pinState, scale, turns);
  return true;
}

export function updatePinOutlinePointerMove(
  global: StagePointerPosition,
  refs: StageRuntimeRefs
): boolean {
  const drag = refs.pinOutlineDragRef?.current;
  const pinState = refs.pinOutlineRef?.current;
  const currentScene = refs.sceneRef.current;
  if (!drag || !pinState || pinState.mode === 'off' || !currentScene) return false;

  const rawLocal = currentScene.disguiseRoot.toLocal(global);
  const local = pinState.constrainPolygon && pinState.constrainPolygon.length >= 3
    ? clampPointInsidePolygon(rawLocal.x, rawLocal.y, pinState.constrainPolygon)
    : rawLocal;
  const nextX = round(local.x, 2);
  const nextY = round(local.y, 2);

  if (drag.kind === 'pin') {
    const nextDraft: PinOutlineDraft = {
      ...drag.draft,
      pins: drag.draft.pins.map((pin) =>
        pin.id === drag.pinId ? { ...pin, x: nextX, y: nextY } : pin
      )
    };
    drag.draft = nextDraft;
    drag.moved = true;
    pinState.draft = nextDraft;
    drawPinOutlineOverlay(currentScene, pinState, hitScale(refs), facingTurns(refs));
    return true;
  }

  const prevEdge = getEdgeConfig(drag.draft, drag.pinId);
  const nextDraft: PinOutlineDraft = {
    ...drag.draft,
    edgesByPinId: {
      ...drag.draft.edgesByPinId,
      [drag.pinId]: {
        ...prevEdge,
        mode: 'curve',
        controlX: nextX,
        controlY: nextY
      }
    }
  };
  drag.draft = nextDraft;
  drag.moved = true;
  pinState.draft = nextDraft;
  drawPinOutlineOverlay(currentScene, pinState, hitScale(refs), facingTurns(refs));
  return true;
}

export function commitPinOutlinePointerUp(refs: StageRuntimeRefs): boolean {
  const drag = refs.pinOutlineDragRef?.current;
  if (!drag) return false;
  refs.pinOutlineDragRef!.current = null;
  const pinState = refs.pinOutlineRef?.current;
  if (pinState) {
    setStageCursor(refs, pinState.mode === 'add' ? 'grab' : 'grab');
  }
  refs.callbacksRef.current.onPinOutlineDraftChange?.(drag.draft, {
    recordHistory: Boolean(drag.moved || drag.isNewPin)
  });
  return true;
}
