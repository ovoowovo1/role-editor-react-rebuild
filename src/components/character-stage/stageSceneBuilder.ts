import { createPeerGlowLayer } from './peerSelectionGlow';
import type { MutableRefObject } from 'react';
import { Container, Graphics } from 'pixi.js';
import type { Rectangle } from 'pixi.js';
import type { RoleDocument } from '../../types/role';
import {
  quarterTurnRotationRadians
} from '../../lib/stage/characterStageHelpers';
import {
  ACTOR_BODY_SCALE,
  buildActorClipForRole,
  createHeadLayerClip,
  prepareDisguiseRoot
} from './actorVisuals';
import { createCollabPresenceOverlayContainers } from './collabPresenceOverlay';
import type { StageSceneState } from './types';

export function buildStageScene({
  stage,
  hitArea,
  hostRef,
  stageBgRef,
  role,
  failedTextures,
  stageScale,
  facingQuarterTurns,
  bodyAnimationLabel,
  onPositionUpdated
}: {
  stage: Container;
  hitArea: Rectangle;
  hostRef: MutableRefObject<HTMLDivElement | null>;
  stageBgRef: MutableRefObject<HTMLDivElement | null>;
  role: RoleDocument;
  failedTextures: Set<string>;
  stageScale: number;
  facingQuarterTurns: number;
  bodyAnimationLabel: string;
  onPositionUpdated?(): void;
}): StageSceneState {
  stage.removeChildren();
  stage.eventMode = 'static';
  stage.hitArea = hitArea;

  const actorStage = new Container();
  actorStage.scale.set(stageScale);
  actorStage.rotation = quarterTurnRotationRadians(facingQuarterTurns);
  stage.addChild(actorStage);

  const actorClipRoot = new Container();
  actorClipRoot.scale.set(ACTOR_BODY_SCALE);
  actorStage.addChild(actorClipRoot);

  const actorClip = buildActorClipForRole(role, failedTextures, bodyAnimationLabel);
  actorClipRoot.addChild(actorClip);

  const { disguiseRoot, headLayerClip } = prepareDisguiseRoot(role, failedTextures);
  actorClip.headClip.setDisguise(disguiseRoot);
  disguiseRoot.addChild(headLayerClip);

  const referenceImagesOverlay = new Container();
  // The overlay itself is passive while its sprite children remain clickable.
  referenceImagesOverlay.eventMode = 'passive';

  const headLayerSelectionOverlay = new Container();
  const headLayerSelectionVisual = createHeadLayerClip(role, failedTextures);
  headLayerSelectionOverlay.visible = false;
  headLayerSelectionOverlay.eventMode = 'none';
  headLayerSelectionOverlay.addChild(headLayerSelectionVisual);

  const hoverHighlightOverlay = new Container();
  hoverHighlightOverlay.visible = false;
  hoverHighlightOverlay.eventMode = 'none';

  const selectionDragController = new Container();
  const selectionDragControllerGraphic = new Graphics();
  const selectionDragControllerVisuals = new Container();
  selectionDragController.visible = false;
  selectionDragController.eventMode = 'none';
  selectionDragController.addChild(selectionDragControllerVisuals, selectionDragControllerGraphic);

  const brushFillOverlay = new Container();
  const brushFillCommittedGraphic = new Graphics();
  const brushFillDraftGraphic = new Graphics();
  brushFillOverlay.visible = false;
  brushFillOverlay.eventMode = 'none';
  brushFillOverlay.addChild(brushFillCommittedGraphic, brushFillDraftGraphic);

  const pinOutlineOverlay = new Container();
  const pinOutlineGraphic = new Graphics();
  const pinOutlineLabelsContainer = new Container();
  pinOutlineOverlay.visible = false;
  pinOutlineOverlay.eventMode = 'none';
  pinOutlineLabelsContainer.eventMode = 'none';
  pinOutlineOverlay.addChild(pinOutlineGraphic, pinOutlineLabelsContainer);

  const {
    collabPresenceOverlay,
    collabPresenceGraphic,
    collabPresenceLabelsContainer
  } = createCollabPresenceOverlayContainers();

  const peerGlowLayer = createPeerGlowLayer();
  const marqueeSelectionGraphic = new Graphics();
  marqueeSelectionGraphic.visible = false;
  marqueeSelectionGraphic.eventMode = 'none';

  disguiseRoot.addChild(
    peerGlowLayer.root,
    hoverHighlightOverlay,
    selectionDragController,
    brushFillOverlay,
    pinOutlineOverlay,
    marqueeSelectionGraphic,
    headLayerSelectionOverlay,
    collabPresenceOverlay
  );

  const updatePosition = () => {
    const host = hostRef.current;
    const background = stageBgRef.current;
    if (!host || !background || actorStage.destroyed) return;
    const hostRect = host.getBoundingClientRect();
    const backgroundRect = background.getBoundingClientRect();
    actorStage.position.set(
      backgroundRect.left - hostRect.left + backgroundRect.width / 2,
      backgroundRect.top - hostRect.top + backgroundRect.height / 2
    );
    onPositionUpdated?.();
  };

  const scene: StageSceneState = {
    actorStage,
    actorClip,
    disguiseRoot,
    headLayerClip,
    referenceImagesOverlay,
    headLayerSelectionOverlay,
    headLayerSelectionVisual,
    selectionDragController,
    selectionDragControllerGraphic,
    selectionDragControllerVisuals,
    hoverHighlightOverlay,
    hoverHighlightDecoId: null,
    hoverHighlightDisplayKey: '',
    hoverHighlightVisual: null,
    brushFillOverlay,
    brushFillCommittedGraphic,
    brushFillDraftGraphic,
    pinOutlineOverlay,
    pinOutlineGraphic,
    pinOutlineLabelsContainer,
    pinOutlineLabelPool: [],
    collabPresenceOverlay,
    collabPresenceGraphic,
    collabPresenceLabelsContainer,
    peerGlowLayer,
    collabPresenceLabelPool: [],
    marqueeSelectionGraphic,
    selectionDragVisualKey: '',
    selectionDragVisualsById: new Map(),
    selectionDragVisualDisplayKeysById: new Map(),
    selectionDragTargetId: null,
    headLayerSelectionActive: false,
    headLayerGlowActive: false,
    failedTextures,
    decoDisplays: new Map(),
    decorationsById: new Map(),
    referenceImageDisplays: new Map(),
    referenceImagesById: new Map(),
    layerOrder: [],
    decorationInteractionEnabled: true,
    decorationHitIndex: null,
    lastDisguiseChildOrder: [],
    updatePosition
  };

  return scene;
}
