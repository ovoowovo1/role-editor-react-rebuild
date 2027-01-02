import { Container, Graphics, Text, TextStyle } from 'pixi.js';
import type { BrushFillMask, BrushFillPoint } from '../../lib/conversion/brushFillToDeco';
import { resolveCurveControlPoint, samplePinOutlineBoundary, type Vec2 } from '../../lib/conversion/pinOutlineGeometry';
import { quarterTurnRotationRadians } from '../../lib/stage/characterStageHelpers';
import { createDecoHoverGlowFilter, createDecoSelectionGlowFilter } from '../../lib/stage/decoSelectionFilter';
import type { PinOutlineStageState } from './types';

let cachedControllerGlowFilter: ReturnType<typeof createDecoSelectionGlowFilter> | null = null;
let cachedHoverGlowFilter: ReturnType<typeof createDecoHoverGlowFilter> | null = null;

export function getCachedControllerGlowFilter(): ReturnType<typeof createDecoSelectionGlowFilter> {
  if (!cachedControllerGlowFilter) cachedControllerGlowFilter = createDecoSelectionGlowFilter({ knockout: true });
  return cachedControllerGlowFilter;
}

export function getCachedHoverGlowFilter(): ReturnType<typeof createDecoHoverGlowFilter> {
  if (!cachedHoverGlowFilter) cachedHoverGlowFilter = createDecoHoverGlowFilter();
  return cachedHoverGlowFilter;
}

interface BrushFillOverlayScene {
  brushFillOverlay: Container;
  brushFillCommittedGraphic: Graphics;
  brushFillDraftGraphic: Graphics;
}

const committedBrushPoints = new WeakMap<Graphics, readonly BrushFillPoint[]>();

function drawBrushPoints(graphic: Graphics, points: readonly BrushFillPoint[], clear = true): void {
  if (clear) graphic.clear();
  if (!points.length) return;

  graphic.beginFill(0x35d0ff, 0.18);
  graphic.lineStyle({ width: 1, color: 0x9cffb2, alpha: 0.36 });
  for (const point of points) {
    graphic.drawCircle(point.x, point.y, point.radius);
  }
  graphic.endFill();
}

/** A committed stroke is drawn immediately and then received again as an immutable prop. */
export function drawBrushFillOverlay(scene: BrushFillOverlayScene, mask: BrushFillMask): void {
  const committed = scene.brushFillCommittedGraphic;
  if (committedBrushPoints.get(committed) !== mask.points) {
    drawBrushPoints(committed, mask.points);
    committedBrushPoints.set(committed, mask.points);
  }
  scene.brushFillDraftGraphic.clear();
  scene.brushFillOverlay.visible = mask.points.length > 0;
  scene.brushFillOverlay.eventMode = 'none';
}

/**
 * Start a transient stroke. The committed graphic is synchronized when the
 * scene is built, when the mask prop changes, and when a stroke is committed,
 * so pointer-down only needs to reset the inexpensive draft layer.
 */
export function beginBrushFillDraft(scene: BrushFillOverlayScene, mask: BrushFillMask, points: readonly BrushFillPoint[]): void {
  drawBrushPoints(scene.brushFillDraftGraphic, points);
  scene.brushFillOverlay.visible = mask.points.length > 0 || points.length > 0;
  scene.brushFillOverlay.eventMode = 'none';
}

/** Append only the newly interpolated points to the transient stroke graphic. */
export function appendBrushFillDraft(scene: BrushFillOverlayScene, points: readonly BrushFillPoint[]): void {
  drawBrushPoints(scene.brushFillDraftGraphic, points, false);
  if (points.length) scene.brushFillOverlay.visible = true;
}

interface PinOutlineOverlayScene {
  pinOutlineOverlay?: Container;
  pinOutlineGraphic?: Graphics;
  pinOutlineLabelsContainer?: Container;
  pinOutlineLabelPool?: Text[];
}

let cachedPinLabelStyle: TextStyle | null = null;
function getPinLabelStyle(): TextStyle {
  cachedPinLabelStyle ??= new TextStyle({
    fontFamily: 'system-ui, -apple-system, sans-serif',
    fontSize: 11,
    fontWeight: '700',
    fill: '#ffffff',
    stroke: '#0f172a',
    strokeThickness: 3,
    align: 'center'
  });
  return cachedPinLabelStyle;
}

function syncPinNumberLabels(
  scene: PinOutlineOverlayScene,
  pins: readonly { id: string; x: number; y: number }[],
  invScale: number,
  facingQuarterTurns: number,
  interactive: boolean
): void {
  const container = scene.pinOutlineLabelsContainer;
  if (!container) return;
  if (!scene.pinOutlineLabelPool) scene.pinOutlineLabelPool = [];
  const pool = scene.pinOutlineLabelPool;
  const counterRotation = -quarterTurnRotationRadians(facingQuarterTurns);
  const labelOffset = Math.max(1.8, 9 * invScale);
  const offsetCos = Math.cos(counterRotation);
  const offsetSin = Math.sin(counterRotation);

  for (let i = 0; i < pins.length; i += 1) {
    let label = pool[i];
    if (!label) {
      try {
        label = new Text(String(i + 1), getPinLabelStyle());
        label.anchor.set(0.5, 0.5);
        label.resolution = 2;
        label.eventMode = 'none';
        container.addChild(label);
        pool.push(label);
      } catch {
        // Headless test environments without a 2D canvas context skip text labels safely.
        return;
      }
    }
    const pin = pins[i];
    const nextText = String(i + 1);
    if (label.text !== nextText) label.text = nextText;
    // Place badge slightly up-right in screen space so it never obscures the pin crosshair.
    const ox = labelOffset * 0.85;
    const oy = -labelOffset * 0.85;
    label.position.set(pin.x + (offsetCos * ox - offsetSin * oy), pin.y + (offsetSin * ox + offsetCos * oy));
    label.scale.set(invScale);
    label.rotation = counterRotation;
    label.alpha = interactive ? 0.96 : 0.65;
    label.visible = true;
  }

  for (let i = pins.length; i < pool.length; i += 1) {
    pool[i].visible = false;
  }
}

function pinThemeColors(theme: PinOutlineStageState['activeTheme']) {
  if (theme === 'blackTarget') {
    return {
      edge: 0x38bdf8,
      edgeHover: 0x7dd3fc,
      fill: 0x0f172a,
      fillAlphaInteractive: 0.38,
      fillAlphaIdle: 0.22,
      secondaryFillAlpha: 0.24,
      pin: 0x38bdf8
    };
  }
  if (theme === 'blackDump') {
    return {
      edge: 0xf97316,
      edgeHover: 0xfdba74,
      fill: 0xf97316,
      fillAlphaInteractive: 0.2,
      fillAlphaIdle: 0.1,
      secondaryFillAlpha: 0.12,
      pin: 0xfb923c
    };
  }
  return {
    edge: 0x38bdf8,
    edgeHover: 0x7dd3fc,
    fill: 0x38bdf8,
    fillAlphaInteractive: 0.11,
    fillAlphaIdle: 0.045,
    secondaryFillAlpha: 0.06,
    pin: 0x38bdf8
  };
}

function drawFilledPolygon(graphic: Graphics, polygon: readonly Vec2[], color: number, alpha: number): void {
  if (polygon.length < 3) return;
  graphic.beginFill(color, alpha);
  graphic.moveTo(polygon[0].x, polygon[0].y);
  for (let i = 1; i < polygon.length; i += 1) {
    graphic.lineTo(polygon[i].x, polygon[i].y);
  }
  graphic.closePath();
  graphic.endFill();
}

function drawPolyline(graphic: Graphics, points: readonly Vec2[]): void {
  if (points.length < 2) return;
  graphic.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i += 1) {
    graphic.lineTo(points[i].x, points[i].y);
  }
}

interface PinOverlayMetrics {
  invScale: number;
  strokeW: number;
  selectedStrokeW: number;
  pinRadius: number;
  hoverRingRadius: number;
  crossHalf: number;
  handleRadius: number;
}

function drawSecondaryOverlays(graphic: Graphics, secondaryList: NonNullable<PinOutlineStageState['secondaryOverlay']>[], metrics: PinOverlayMetrics): void {
  const { invScale, strokeW, selectedStrokeW, pinRadius } = metrics;
  for (const sec of secondaryList) {
    const secColors = pinThemeColors(sec.theme);
    const secSampled = samplePinOutlineBoundary(sec.draft, Math.max(0.5, 1.0 * invScale));
    if (secSampled.isClosed) {
      drawFilledPolygon(graphic, secSampled.polygon, secColors.fill, secColors.secondaryFillAlpha);
    }
    for (const edge of secSampled.edges) {
      if (edge.points.length < 2) continue;
      const isOutOfBounds = Boolean(sec.outOfBoundsEdgePinIds?.has(edge.pinId));
      graphic.lineStyle({
        width: isOutOfBounds ? selectedStrokeW : strokeW,
        color: isOutOfBounds ? 0xf87171 : secColors.edge,
        alpha: isOutOfBounds ? 0.96 : 0.72
      });
      drawPolyline(graphic, edge.points);
    }
    for (const pin of sec.draft.pins) {
      const isOutOfBounds = Boolean(sec.outOfBoundsPinIds?.has(pin.id));
      graphic.lineStyle({ width: Math.max(0.18, 1.0 * invScale), color: 0x0f172a, alpha: isOutOfBounds ? 0.95 : 0.65 });
      graphic.beginFill(isOutOfBounds ? 0xf87171 : secColors.pin, isOutOfBounds ? 0.95 : 0.6);
      graphic.drawCircle(pin.x, pin.y, pinRadius * (isOutOfBounds ? 0.9 : 0.72));
      graphic.endFill();
    }
  }
}

function drawActivePinEdges(
  graphic: Graphics,
  edges: ReturnType<typeof samplePinOutlineBoundary>['edges'],
  state: PinOutlineStageState,
  colors: ReturnType<typeof pinThemeColors>,
  interactive: boolean,
  metrics: PinOverlayMetrics
): void {
  const { strokeW, selectedStrokeW } = metrics;
  const hovered = state.hoveredTarget;
  for (const edge of edges) {
    if (edge.points.length < 2) continue;
    const isError = Boolean(edge.error) || Boolean(state.outOfBoundsEdgePinIds?.has(edge.pinId));
    const isSelected = state.draft.selectedEdgePinId === edge.pinId;
    const isHovered = hovered?.kind === 'edge' && hovered.pinId === edge.pinId;
    const color = isError ? 0xf87171 : isSelected ? 0xfacc15 : isHovered ? colors.edgeHover : colors.edge;
    const width = isSelected || isError || isHovered ? selectedStrokeW : strokeW;
    graphic.lineStyle({ width, color, alpha: interactive ? 0.96 : 0.55 });
    drawPolyline(graphic, edge.points);
  }
}

function drawBezierControlHandles(graphic: Graphics, state: PinOutlineStageState, metrics: PinOverlayMetrics): void {
  const pins = state.draft.pins;
  if (pins.length < 2) return;
  const { invScale, strokeW, hoverRingRadius, handleRadius } = metrics;
  const hovered = state.hoveredTarget;
  const edgeCount = pins.length >= 3 ? pins.length : 1;
  for (let i = 0; i < edgeCount; i += 1) {
    const a = pins[i];
    const b = pins[(i + 1) % pins.length];
    const ctrl = resolveCurveControlPoint(state.draft, a, b);
    if (!ctrl) continue;
    const cx = ctrl.x;
    const cy = ctrl.y;
    const isSelected = state.draft.selectedEdgePinId === a.id;
    const isHovered = hovered?.kind === 'control' && hovered.pinId === a.id;

    graphic.lineStyle({ width: Math.max(0.18, 1.1 * invScale), color: 0xfde047, alpha: 0.65 });
    graphic.moveTo(a.x, a.y);
    graphic.lineTo(cx, cy);
    graphic.lineTo(b.x, b.y);

    if (isHovered) {
      graphic.lineStyle({ width: strokeW, color: 0xfef08a, alpha: 0.85 });
      graphic.beginFill(0xfacc15, 0.22);
      graphic.drawCircle(cx, cy, hoverRingRadius);
      graphic.endFill();
    }

    graphic.lineStyle({ width: strokeW, color: 0x0f172a, alpha: 0.95 });
    graphic.beginFill(isSelected || isHovered ? 0xfacc15 : 0xfef08a, 0.95);
    graphic.moveTo(cx, cy - handleRadius);
    graphic.lineTo(cx + handleRadius, cy);
    graphic.lineTo(cx, cy + handleRadius);
    graphic.lineTo(cx - handleRadius, cy);
    graphic.closePath();
    graphic.endFill();
  }
}

function drawPinMarkers(
  graphic: Graphics,
  state: PinOutlineStageState,
  colors: ReturnType<typeof pinThemeColors>,
  interactive: boolean,
  metrics: PinOverlayMetrics
): void {
  const { invScale, strokeW, pinRadius, hoverRingRadius, crossHalf } = metrics;
  const hovered = state.hoveredTarget;
  const pins = state.draft.pins;
  for (let i = 0; i < pins.length; i += 1) {
    const pin = pins[i];
    const isOutOfBounds = Boolean(state.outOfBoundsPinIds?.has(pin.id));
    const isSelected = state.draft.selectedPinId === pin.id;
    const isHovered = hovered?.kind === 'pin' && hovered.pinId === pin.id;
    const fillColor = isOutOfBounds ? 0xf87171 : isSelected ? 0xfacc15 : i === 0 ? 0x4ade80 : colors.pin;
    const alpha = interactive ? 0.96 : 0.6;

    if (isOutOfBounds || isHovered || isSelected) {
      graphic.lineStyle({
        width: strokeW,
        color: isOutOfBounds ? 0xf87171 : isSelected ? 0xfacc15 : colors.edgeHover,
        alpha: 0.9
      });
      graphic.beginFill(fillColor, 0.22);
      graphic.drawCircle(pin.x, pin.y, hoverRingRadius);
      graphic.endFill();
    }

    graphic.lineStyle({ width: strokeW, color: 0x0f172a, alpha });
    graphic.beginFill(fillColor, alpha);
    graphic.drawCircle(pin.x, pin.y, pinRadius);
    graphic.endFill();

    graphic.lineStyle({ width: Math.max(0.18, 1.3 * invScale), color: 0x0f172a, alpha });
    graphic.moveTo(pin.x - crossHalf, pin.y - crossHalf);
    graphic.lineTo(pin.x + crossHalf, pin.y + crossHalf);
    graphic.moveTo(pin.x + crossHalf, pin.y - crossHalf);
    graphic.lineTo(pin.x - crossHalf, pin.y + crossHalf);
  }
}

export function drawPinOutlineOverlay(scene: PinOutlineOverlayScene, state: PinOutlineStageState, stageScale = 1, facingQuarterTurns = 0): void {
  const overlay = scene.pinOutlineOverlay;
  const graphic = scene.pinOutlineGraphic;
  if (!overlay || !graphic) return;

  graphic.clear();
  const pins = state.draft.pins;
  const secondary = state.secondaryOverlay;
  const secondaryList = secondary ? [secondary, ...(secondary.extraOverlays ?? [])].filter(item => item.draft.pins.length > 0) : [];
  const hasSecondary = secondaryList.length > 0;
  const interactive = state.mode !== 'off';
  if (!interactive && pins.length === 0 && !hasSecondary) {
    overlay.visible = false;
    overlay.eventMode = 'none';
    syncPinNumberLabels(scene, [], 1, facingQuarterTurns, false);
    return;
  }

  overlay.visible = pins.length > 0 || hasSecondary;
  overlay.eventMode = 'none';

  const invScale = 1 / Math.max(1, Number.isFinite(stageScale) ? stageScale : 1);
  const metrics: PinOverlayMetrics = {
    invScale,
    strokeW: Math.max(0.22, 1.6 * invScale),
    selectedStrokeW: Math.max(0.32, 2.6 * invScale),
    pinRadius: Math.max(0.85, 5.2 * invScale),
    hoverRingRadius: Math.max(1.4, 9 * invScale),
    crossHalf: Math.max(1.0, 6.2 * invScale),
    handleRadius: Math.max(0.75, 4.6 * invScale)
  };

  const colors = pinThemeColors(state.activeTheme);
  const sampled = pins.length > 0 ? samplePinOutlineBoundary(state.draft, Math.max(0.5, 1.0 * invScale)) : null;

  // Draw active polygon interior tint FIRST when editing outer blackTarget so inner orange dump zones render cleanly on top.
  const drawActiveFillFirst = state.activeTheme === 'blackTarget' && secondaryList.some(item => item.theme === 'blackDump');
  if (drawActiveFillFirst && sampled && sampled.isClosed) {
    drawFilledPolygon(graphic, sampled.polygon, colors.fill, interactive ? colors.fillAlphaInteractive : colors.fillAlphaIdle);
  }

  drawSecondaryOverlays(graphic, secondaryList, metrics);

  if (!pins.length || !sampled) {
    syncPinNumberLabels(scene, [], 1, facingQuarterTurns, false);
    return;
  }

  if (!drawActiveFillFirst && sampled.isClosed) {
    drawFilledPolygon(graphic, sampled.polygon, colors.fill, interactive ? colors.fillAlphaInteractive : colors.fillAlphaIdle);
  }

  drawActivePinEdges(graphic, sampled.edges, state, colors, interactive, metrics);
  if (interactive) {
    drawBezierControlHandles(graphic, state, metrics);
  }
  drawPinMarkers(graphic, state, colors, interactive, metrics);
  syncPinNumberLabels(scene, pins, invScale, facingQuarterTurns, interactive);
}

export function createLargeMultiDragPreview(width: number, height: number): Container {
  const container = new Container();
  const graphic = new Graphics();
  const halfWidth = Math.max(14, Math.min(width / 2 + 8, 220));
  const halfHeight = Math.max(14, Math.min(height / 2 + 8, 220));

  graphic.lineStyle({ width: 1.5, color: 0x38bdf8, alpha: 0.95 });
  graphic.drawRect(-halfWidth, -halfHeight, halfWidth * 2, halfHeight * 2);
  graphic.lineStyle({ width: 2, color: 0xf8fafc, alpha: 0.95 });
  graphic.moveTo(-12, 0);
  graphic.lineTo(12, 0);
  graphic.moveTo(0, -12);
  graphic.lineTo(0, 12);
  graphic.beginFill(0x38bdf8, 0.18);
  graphic.drawCircle(0, 0, 16);
  graphic.endFill();

  container.addChild(graphic);
  container.eventMode = 'none';
  return container;
}
