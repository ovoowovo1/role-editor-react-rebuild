import { Container, Graphics, Text, TextStyle } from 'pixi.js';
import { quarterTurnRotationRadians } from '../../lib/stage/characterStageHelpers';
import type { RemotePeerPresence } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import type { StageSceneState } from './types';

function parseHexColor(color: string, fallback = 0x38bdf8): number {
  const cleaned = color.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return Number.parseInt(cleaned, 16);
  }
  return fallback;
}

function createPeerLabelStyle(): TextStyle {
  return new TextStyle({
    fontFamily: 'system-ui, -apple-system, sans-serif',
    fontSize: 10,
    fontWeight: '700',
    fill: '#ffffff',
    stroke: '#0f172a',
    strokeThickness: 2.5
  });
}

export function drawCollabPresenceOverlay(
  scene: StageSceneState,
  role: RoleDocument,
  remotePeers: readonly RemotePeerPresence[],
  stageScale: number,
  facingQuarterTurns: number
): void {
  const overlay = scene.collabPresenceOverlay;
  const graphic = scene.collabPresenceGraphic;
  const labelsContainer = scene.collabPresenceLabelsContainer;
  if (!overlay || !graphic || !labelsContainer) return;

  graphic.clear();
  const pool = (scene.collabPresenceLabelPool ??= []);

  if (!remotePeers.length) {
    overlay.visible = false;
    for (const label of pool) label.visible = false;
    return;
  }

  overlay.visible = true;
  overlay.eventMode = 'none';

  const invScale = 1 / Math.max(0.5, stageScale || 1);
  const counterRotation = -quarterTurnRotationRadians(facingQuarterTurns);
  const strokeWidth = Math.max(1, 1.5 * invScale);
  const decoById = new Map(role.decorations.map((deco) => [deco.id, deco] as const));

  let labelIdx = 0;
  for (const peer of remotePeers) {
    const colorNum = parseHexColor(peer.color);

    // 1. Draw selection bounding box around peer's selected decorations
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const id of peer.selectedIds) {
      const deco = decoById.get(id);
      if (!deco || deco.visible === false) continue;
      const half = 14 * Math.max(0.5, Math.abs(deco.scaleX), Math.abs(deco.scaleY));
      minX = Math.min(minX, deco.x - half);
      minY = Math.min(minY, deco.y - half);
      maxX = Math.max(maxX, deco.x + half);
      maxY = Math.max(maxY, deco.y + half);
    }

    if (Number.isFinite(minX) && Number.isFinite(minY)) {
      const pad = 4 * invScale;
      graphic.lineStyle({ width: strokeWidth, color: colorNum, alpha: 0.9 });
      graphic.beginFill(colorNum, 0.08);
      graphic.drawRoundedRect(
        minX - pad,
        minY - pad,
        Math.max(8, maxX - minX + pad * 2),
        Math.max(8, maxY - minY + pad * 2),
        3 * invScale
      );
      graphic.endFill();
    }

    // 2. Draw peer's live cursor arrow + name label
    if (peer.cursor && Number.isFinite(peer.cursor.x) && Number.isFinite(peer.cursor.y)) {
      const { x, y } = peer.cursor;
      const arrowSize = 10 * invScale;
      const cos = Math.cos(counterRotation);
      const sin = Math.sin(counterRotation);
      const rot = (dx: number, dy: number): [number, number] => [
        x + dx * cos - dy * sin,
        y + dx * sin + dy * cos
      ];
      const p0 = rot(0, 0);
      const p1 = rot(arrowSize * 0.85, arrowSize * 0.45);
      const p2 = rot(arrowSize * 0.35, arrowSize * 0.95);

      graphic.lineStyle({ width: strokeWidth, color: 0xffffff, alpha: 0.95 });
      graphic.beginFill(colorNum, 0.95);
      graphic.moveTo(p0[0], p0[1]);
      graphic.lineTo(p1[0], p1[1]);
      graphic.lineTo(p2[0], p2[1]);
      graphic.closePath();
      graphic.endFill();

      let label = pool[labelIdx];
      if (!label) {
        try {
          label = new Text('', createPeerLabelStyle());
          label.eventMode = 'none';
          labelsContainer.addChild(label);
          pool[labelIdx] = label;
        } catch {
          label = undefined as unknown as Text;
        }
      }
      if (label) {
        label.text = peer.name;
        const [lx, ly] = rot(arrowSize * 0.9, arrowSize * 0.65);
        label.position.set(lx, ly);
        label.scale.set(invScale);
        label.rotation = counterRotation;
        label.visible = true;
      }
      labelIdx += 1;
    }
  }

  for (let i = labelIdx; i < pool.length; i += 1) {
    if (pool[i]) pool[i].visible = false;
  }
}

export function createCollabPresenceOverlayContainers(): {
  collabPresenceOverlay: Container;
  collabPresenceGraphic: Graphics;
  collabPresenceLabelsContainer: Container;
} {
  const collabPresenceOverlay = new Container();
  const collabPresenceGraphic = new Graphics();
  const collabPresenceLabelsContainer = new Container();
  collabPresenceOverlay.visible = false;
  collabPresenceOverlay.eventMode = 'none';
  collabPresenceLabelsContainer.eventMode = 'none';
  collabPresenceOverlay.addChild(collabPresenceGraphic, collabPresenceLabelsContainer);
  return { collabPresenceOverlay, collabPresenceGraphic, collabPresenceLabelsContainer };
}
