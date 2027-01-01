import type { DecorationTransformTarget } from '../../lib/editor/editorHistoryTypes';
import type { createPeerGlowLayer } from './peerSelectionGlow';
import type { MutableRefObject } from 'react';
import type { Container, Graphics, Sprite, Text } from 'pixi.js';
import type { BrushFillMask, BrushFillPoint } from '../../lib/conversion/brushFillToDeco';
import type {
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode
} from '../../types/pinOutline';
import type { Vec2 } from '../../lib/conversion/pinOutlineGeometry';
import type { ActorClip } from '../../lib/runtime/actorClip';
import type { GafMovieClip } from '../../lib/runtime/gafMovieClip';
import type { DragPreview, CollabCursorPoint, PeerMotionSource, RemotePeerPresence } from '../../types/collab';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import type { DecorationHitIndex } from './decorationHitIndex';

export interface StagePointerPosition {
  x: number;
  y: number;
}

export interface DraggedDisplayItem {
  id: string;
  container: Container;
  startX: number;
  startY: number;
}

export type DragVisual =
  | {
      kind: 'direct';
      container: Container;
      startX: number;
      startY: number;
      currentX?: number;
      currentY?: number;
    }
  | {
      kind: 'multi';
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
      items: DraggedDisplayItem[];
    }
  | {
      kind: 'preview';
      container: Container;
      startX: number;
      startY: number;
      currentX?: number;
      currentY?: number;
    }
  | {
      kind: 'reference-image';
      id: string;
      container: Container;
      startX: number;
      startY: number;
      currentX?: number;
      currentY?: number;
    };

export interface DragState {
  preview?: DragPreview;
  selectionIds: string[];
  offsetX: number;
  offsetY: number;
  controllerStartX: number;
  controllerStartY: number;
  visual: DragVisual;
}

export interface BrushDrawState {
  points: BrushFillPoint[];
}

export interface PinOutlineHoverTarget {
  kind: 'pin' | 'control' | 'edge';
  pinId: string;
}

export type PinOutlineVisualTheme = 'outline' | 'blackTarget' | 'blackDump';

export interface PinOutlineSecondaryOverlay {
  draft: PinOutlineDraft;
  theme: PinOutlineVisualTheme;
  outOfBoundsPinIds?: ReadonlySet<string>;
  outOfBoundsEdgePinIds?: ReadonlySet<string>;
  /** Additional non-editable overlays to render alongside this secondary overlay (e.g. other dump zones). */
  extraOverlays?: readonly PinOutlineSecondaryOverlay[];
}

export interface PinOutlineStageState {
  mode: PinOutlineInteractionMode;
  draft: PinOutlineDraft;
  hoveredTarget?: PinOutlineHoverTarget | null;
  activeTheme?: PinOutlineVisualTheme;
  secondaryOverlay?: PinOutlineSecondaryOverlay | null;
  /** When non-null, new pins must be inside this polygon and drags clamp inside it. Empty array blocks adding pins. */
  constrainPolygon?: readonly Vec2[] | null;
  outOfBoundsPinIds?: ReadonlySet<string>;
  outOfBoundsEdgePinIds?: ReadonlySet<string>;
}

export interface PinOutlineDragState {
  kind: 'pin' | 'control';
  pinId: string;
  draft: PinOutlineDraft;
  moved: boolean;
  isNewPin?: boolean;
}

export interface StageCallbacks {
  onCommitDrag(selectionIds: readonly string[], dx: number, dy: number): void;
  onCommitReferenceImageDrag?(id: string, dx: number, dy: number): void;
  onSelectDecoration?(id: string, additive: boolean): void;
  onSelectMultipleDecorations?(ids: string[]): void;
  onClearSelection(): void;
  onBrushFillMaskChange?(mask: BrushFillMask): void;
  onPinOutlineDraftChange?(draft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
  onCollabDragPreview?(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void;
  onCollabCursorMove?(point: CollabCursorPoint | null): void;
}

export interface BrushFillState {
  active: boolean;
  brushSize: number;
  mask: BrushFillMask;
}

export interface StageSceneBuildConfig {
  stageScale: number;
  facingQuarterTurns: number;
  bodyAnimationLabel: string;
}

export interface ReferenceImageOptions {
  onPointerDown(id: string, global: StagePointerPosition, disguiseRoot: Container): void;
}

export interface DecoDisplayRecord {
  container: Container;
  displayKey: string;
  transformKey: string;
  appliedDecoration?: DecorationLayer;
}

export interface ReferenceImageDisplayRecord {
  container: Container;
  sprite: Sprite;
  displayKey: string;
  appliedImage?: ReferenceImageLayer;
  releaseUrl?(): void;
}

export interface StageSceneState {
  actorStage: Container;
  actorClip: ActorClip;
  disguiseRoot: Container;
  headLayerClip: GafMovieClip;
  headLayerSelectionOverlay: Container;
  headLayerSelectionVisual: GafMovieClip;
  selectionDragController: Container;
  selectionDragControllerVisuals: Container;
  dragPreviewContainer?: Container | null;
  hoverHighlightOverlay?: Container;
  hoverHighlightDecoId?: string | null;
  hoverHighlightDisplayKey?: string;
  hoverHighlightVisual?: Container | null;
  brushFillOverlay: Container;
  brushFillCommittedGraphic: Graphics;
  brushFillDraftGraphic: Graphics;
  pinOutlineOverlay?: Container;
  pinOutlineGraphic?: Graphics;
  pinOutlineLabelsContainer?: Container;
  pinOutlineLabelPool?: Text[];
  peerGlowLayer?: ReturnType<typeof createPeerGlowLayer>;
  peerCursors?: ReturnType<typeof import('./collabPresenceOverlay').createPeerCursors>;
  marqueeSelectionGraphic?: Graphics;
  selectionDragVisualsById: Map<string, Container>;
  selectionDragVisualDisplayKeysById: Map<string, string>;
  selectionDragTargetId: string | null;
  headLayerSelectionActive: boolean;
  headLayerGlowActive: boolean;
  failedTextures: Set<string>;
  displaySync?: { decorations: RoleDocument['decorations']; pending: Set<string> };
  dragBatch?: ReturnType<typeof import('./dragBatch').beginDragBatch>;
  remoteDragPositions?: Map<string, StagePointerPosition>;
  remoteTransformPositions?: Map<string, Pick<DecorationTransformTarget, 'rotation' | 'scaleX' | 'scaleY'>>;
  decoDisplays: Map<string, DecoDisplayRecord>;
  decorationsById: Map<string, DecorationLayer>;
  referenceImageDisplays: Map<string, ReferenceImageDisplayRecord>;
  referenceImagesById: Map<string, ReferenceImageLayer>;
  layerOrder: string[];
  decorationInteractionEnabled: boolean;
  decorationHitIndex?: DecorationHitIndex | null;
  lastDisguiseChildOrder: Container[];
  updatePosition(): void;
}

export interface StagePlaybackConfig {
  bodyAnimationLabel: string;
  bodyAnimationPlaying: boolean;
  bodyAnimationRestartKey: number;
}

export interface StageBrushFillConfig {
  active?: boolean;
  brushSize?: number;
  mask?: BrushFillMask;
  onMaskChange?(mask: BrushFillMask): void;
}

export interface StagePinOutlineConfig {
  mode?: PinOutlineInteractionMode;
  draft?: PinOutlineDraft;
  theme?: PinOutlineVisualTheme;
  secondaryOverlay?: PinOutlineSecondaryOverlay | null;
  constrainPolygon?: readonly Vec2[] | null;
  outOfBoundsPinIds?: ReadonlySet<string>;
  outOfBoundsEdgePinIds?: ReadonlySet<string>;
  onDraftChange?(draft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
}

export interface StageCollabConfig {
  motion?: PeerMotionSource;
  remotePeers?: readonly RemotePeerPresence[];
  onDragPreview?(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void;
  onCursorMove?(point: CollabCursorPoint | null): void;
}

export interface StageLocksConfig {
  lockedLayerIds?: ReadonlySet<string>;
  lockedReferenceImageIds?: ReadonlySet<string>;
}

export interface StageInteractionOptions {
  headGlowAlwaysOn?: boolean;
  stageDecoClickSelect?: boolean;
}

export interface StageSelectionHandlers {
  onCommitDrag(selectionIds: readonly string[], dx: number, dy: number): void;
  onCommitReferenceImageDrag(id: string, dx: number, dy: number): void;
  onSelectDecoration?(id: string, additive: boolean): void;
  onSelectMultipleDecorations?(ids: string[]): void;
  onClearSelection(): void;
}

export interface StageRuntimeRefs {
  roleRef: MutableRefObject<RoleDocument>;
  selectedIdsRef: MutableRefObject<string[]>;
  selectedReferenceImageIdRef: MutableRefObject<string | null>;
  callbacksRef: MutableRefObject<StageCallbacks>;
  brushFillRef: MutableRefObject<BrushFillState>;
  pinOutlineRef?: MutableRefObject<PinOutlineStageState>;
  pinOutlineDragRef?: MutableRefObject<PinOutlineDragState | null>;
  stageScaleRef?: MutableRefObject<number>;
  facingQuarterTurnsRef?: MutableRefObject<number>;
  canvasViewRef?: MutableRefObject<HTMLCanvasElement | null>;
  sceneRef: MutableRefObject<StageSceneState | null>;
  dragRef: MutableRefObject<DragState | null>;
  brushDrawRef: MutableRefObject<BrushDrawState | null>;
  referenceImagesRef?: MutableRefObject<ReferenceImageLayer[]>;
  layerOrderRef?: MutableRefObject<string[]>;
  headGlowAlwaysOnRef?: MutableRefObject<boolean>;
  stageDecoClickSelectRef?: MutableRefObject<boolean>;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
  lockedReferenceImageIdsRef?: MutableRefObject<ReadonlySet<string>>;
}
